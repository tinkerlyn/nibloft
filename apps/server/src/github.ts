import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { dateTimeFormat, intlLocale, t } from "@nibloft/shared";
import {
  changeGitHubInput,
  connectGitHubInput,
  GITHUB,
  GITHUB_CONNECTIONS_MAX,
  GITHUB_PROJECTS_MAX,
  gitHubRepository,
  gitHubRuleInput,
  needsSomebody,
  type GitHubConnection,
  type GitHubOwnToken,
  type GitHubProblem,
  type GitHubProjectChoice,
  type GitHubRule,
  type PullChoice,
} from "@nibloft/shared/github";
import { PRODUCT_MANAGEMENT } from "@nibloft/shared/trackers";
import { and, asc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { audit } from "./audit.js";
import type { DbLike } from "./db/index.js";
import { githubConnections, githubItems, githubProjects, githubTokens, pages, users, workspaces } from "./db/schema.js";
import { DeliveryError } from "./event-delivery.js";
import type { FeatureNoticeKind } from "./feature-notices.js";
import type { FeatureJob, FeatureTimer } from "./feature-work.js";
import {
  askGitHub,
  GitHubRefusal,
  isPullRequest,
  itemOf,
  numberIn,
  PAGE_SIZE,
  referenceOf,
  repositoryOf,
  stateOf,
  type GitHubAnswer,
  type GitHubItem,
} from "./github-api.js";
import { Following, lastPulls, projectChoices, projectsOf, pullsIn } from "./github-items.js";
import { HttpError, notFound, parseBody } from "./http.js";
import { SlowDown, type LinkNews, type LinkProvider, type LinkReference } from "./link-providers.js";
import { getPageRole, getWorkspaceRole } from "./permissions.js";
import { minuteLimiter } from "./rate-limit.js";
import { decryptSecret, encryptSecret, secretKey } from "./secrets.js";
import type { FeatureRoute, FeatureSpace, FeatureUse, Thing } from "./space-features.js";

/**
 * GitHub repositories connected with a space by somebody's token (feature "Product management"), and the link provider for their
 * pull requests and issues. How it works: docs/TRACKER_CONTRACTS.md, "GitHub repositories".
 *
 * Every three minutes each connection is asked for the pull requests that changed since the last time. What GitHub says is stored
 * in `github_items`, and the links to it and the items it names follow in the same transaction (github-items.ts). Connections don't wait for each other, and each rests by itself.
 */

/** What is half read. `page` is the next one. */
export interface GitHubReading {
  /** The changed ones, newest first. `top`: the newest when it began, `etag`: of the first page then. */
  changed?: { top: number; etag: string | null; page: number };
  /** All open ones. `since`: when it began. */
  open?: { since: number; page: number };
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const EVERY = 3 * MINUTE;
/** Of one attempt, for all connections of a space. What isn't read after `ENOUGH` goes on in the next round. */
const SECONDS = 120;
const ENOUGH = 75 * SECOND;
/** Connections of one space at the same time. Each asks one thing after the other, as GitHub wishes. */
const LANES = 4;
/** The first look takes the pull requests that changed last, and all open ones. Others are asked about once a link leads to them. */
const FIRST_PAGES = 6;
const MAX_OPEN_PAGES = 40;
/** Requests of an hour that are left for what else the person uses their token's limit for. */
const RESERVE = 200;
/** After failures in a row. The first is followed by the usual next round. */
const PAUSES = [0, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR];
/** What needs somebody is tried again now and then: GitHub can be wrong for a moment, and a token can be given more rights. */
const TRY_AGAIN: Partial<Record<GitHubProblem, number>> = { token: DAY, rights: HOUR, gone: HOUR };
/** An answer from the table is as good as one of GitHub's while the last round isn't older. */
const FRESH = 15 * MINUTE;
const TOGETHER = 25;
/** Live events of over 100 pages within 150 ms tell nobody (events.ts): a pause after so many links. */
const LINKS_AT_ONCE = 40;
const WARN_BEFORE = 7 * DAY;

const TIMER = "product-management-github";
const ASK = "product-management-github-ask";
const TOKEN_NOTICE = "github_token";

type Connection = typeof githubConnections.$inferSelect;
type Token = typeof githubTokens.$inferSelect;
/** As an answer of GitHub's describes it. */
type FoundItem = NonNullable<ReturnType<typeof itemOf>>;
type Item = Omit<typeof githubItems.$inferSelect, "connectionId" | "seenAt" | "etag">;

/** A connection while it is asked. */
interface Session {
  id: string;
  workspaceId: string;
  repositoryId: number;
  /** As GitHub writes it now. */
  name: string;
  token: string;
  /** As it is stored: another one means that somebody entered another. */
  sealed: string;
  expiresAt?: Date;
  signal: AbortSignal;
  /** Nothing more is begun after that. */
  until: number;
  /** Links that changed since the last pause. */
  links: number;
  /** It was asked whether the name still leads to this repository. */
  met?: boolean;
}

/** The connection or its token is gone, or the feature is off there since. What was under way counts for nothing. */
class Stopped extends Error {}

const byId = (id: string) => eq(githubConnections.id, id);
const addressOf = (name: string) => `/repos/${name.split("/").map(encodeURIComponent).join("/")}`;

const newsOf = (connection: Connection, item: Item): LinkNews => ({
  reference: referenceOf(connection.repositoryId, item.number),
  kind: item.kind,
  state: stateOf(item),
  title: (connection.titles && item.title) || null,
});

/** Overwritten in the file, too: deleted alone, a token's bytes stay there until something else needs the room. */
function erase(tx: DbLike, connectionIds: string[]) {
  tx.all(sql`PRAGMA secure_delete = ON`);
  try {
    tx.delete(githubTokens).where(inArray(githubTokens.connectionId, connectionIds)).run();
  } finally {
    tx.all(sql`PRAGMA secure_delete = OFF`);
  }
}

/** Runs these one after the other, in so many lanes. */
async function inLanes<T>(all: readonly T[], run: (one: T) => Promise<void>) {
  const left = [...all];
  await Promise.all(
    Array.from({ length: Math.min(LANES, left.length) }, async () => {
      for (let one = left.shift(); one !== undefined; one = left.shift()) await run(one);
    }),
  );
}

export class GitHub {
  private readonly key: Buffer;
  /** Connections that are asked at the moment: by the timer, or by the job of a new one. */
  private readonly busy = new Set<string>();
  /** A token was deleted, and the log of writes may still hold its encrypted bytes. */
  private isUnswept = false;
  /** Checks of tokens, by person: GitHub refuses a server that sends many wrong ones. */
  private readonly checks = minuteLimiter(10);

  constructor(private readonly app: FastifyInstance) {
    this.key = secretKey(app.config.appSecret, "nibloft-github-token");
  }

  private find(db: DbLike, id: string): { connection: Connection; token: Token | null } | undefined {
    return db
      .select({ connection: githubConnections, token: githubTokens })
      .from(githubConnections)
      .leftJoin(githubTokens, eq(githubTokens.connectionId, githubConnections.id))
      .where(byId(id))
      .get();
  }

  private in(db: DbLike, workspaceId: string): Connection[] {
    return db.select().from(githubConnections).where(eq(githubConnections.workspaceId, workspaceId)).orderBy(asc(githubConnections.name)).all();
  }

  // --- The link provider --------------------------------------------------------------------------

  readonly provider: LinkProvider = {
    id: GITHUB,
    name: () => "GitHub",
    privateTitles: true,
    kinds: {
      pull: (reference) => t("github.pull", { number: String(numberIn(reference)) }),
      issue: (reference) => t("github.issue", { number: String(numberIn(reference)) }),
    },
    states: {
      open: { label: () => t("github.state.open"), tone: "green" },
      draft: { label: () => t("github.state.draft"), tone: "gray" },
      merged: { label: () => t("github.state.merged"), tone: "purple" },
      closed: { label: () => t("github.state.closed"), tone: "red" },
      done: { label: () => t("github.state.closed"), tone: "purple" },
      not_planned: { label: () => t("github.state.notPlanned"), tone: "gray" },
      missing: { label: () => t("github.state.missing"), tone: "gray" },
    },
    // Two repositories of a space have two tokens: what is wrong with one is nothing to the other.
    apart: (reference) => reference.split("#")[0]!,
    recognise: (url, { workspaceId }) => this.recognise(url, workspaceId),
    refresh: (links, { space, signal }) => this.refresh(links, space, signal),
  };

  /** Only of repositories connected with this space. */
  private recognise(url: URL, workspaceId: string): LinkReference | null {
    if (!/^(www\.)?github\.com$/.test(url.host)) return null;
    const [, name, what, number] = /^\/([^/]+\/[^/]+)\/(pull|issues)\/([1-9]\d{0,9})(?:\/|$)/.exec(url.pathname) ?? [];
    if (!name) return null;
    const known = this.app.db
      .select({ repositoryId: githubConnections.repositoryId, name: githubConnections.name, formerNames: githubConnections.formerNames })
      .from(githubConnections)
      .where(eq(githubConnections.workspaceId, workspaceId))
      .all();
    const wanted = name.toLowerCase();
    // Another repository can have the name that one of them had before.
    const found = known.find((one) => one.name.toLowerCase() === wanted) ?? known.find(({ formerNames }) => formerNames.includes(wanted));
    return found ? { reference: referenceOf(found.repositoryId, Number(number)), kind: what === "pull" ? "pull" : "issue" } : null;
  }

  /**
   * What is known of these, all of one repository. Of pull requests the rounds tell each change, so the table answers; issues, and
   * pull requests that no round came to, are asked for one by one.
   */
  private async refresh(links: readonly LinkReference[], { workspaceId }: FeatureSpace, signal: AbortSignal): Promise<LinkNews[]> {
    const { db } = this.app;
    const repositoryId = Number(links[0]!.reference.split("#")[0]);
    const connection = this.in(db, workspaceId).find((one) => one.repositoryId === repositoryId);
    const now = Date.now();
    if (!connection) return [];
    const isFresh = connection.problem === null && connection.answeredAt !== null && Math.abs(now - connection.answeredAt.getTime()) < FRESH;
    const known = new Map(
      db
        .select()
        .from(githubItems)
        .where(
          and(
            eq(githubItems.connectionId, connection.id),
            sql`${githubItems.number} IN (SELECT value FROM json_each(${JSON.stringify(links.map(({ reference }) => numberIn(reference)))}))`,
          ),
        )
        .all()
        .map((item) => [item.number, item]),
    );
    const news: LinkNews[] = [];
    const open: { reference: string; number: number; kind: GitHubItem["kind"]; etag: string | null }[] = [];
    for (const { reference, kind } of links) {
      const number = numberIn(reference);
      const item = known.get(number);
      if (item?.kind !== "pull") open.push({ reference, number, kind: item?.kind ?? (kind === "issue" ? "issue" : "pull"), etag: item?.etag ?? null });
      else if (isFresh) news.push(newsOf(connection, item));
      // A link that is new gets what was known last, with the date it is from. The others have that already.
      else this.app.linkProviders.linksChanged(db, GITHUB, newsOf(connection, item), [workspaceId], connection.answeredAt ?? item.seenAt);
    }
    if (!open.length || needsSomebody(connection.problem) || this.rests(connection, now)) return news;
    const session = this.session(connection, this.find(db, connection.id)?.token ?? null, signal, now + 20 * SECOND);
    if (typeof session === "string") return news;
    let checked = false;
    try {
      for (const { reference, number, kind, etag } of open) {
        if (Date.now() > session.until) break;
        const found = await this.look(session, number, kind, etag);
        if (found) news.push(newsOf(this.find(db, connection.id)?.connection ?? connection, found));
        else {
          // Perhaps it is the whole repository that can't be read any more: then links keep what they had.
          if (!checked) await this.meet(session);
          checked = true;
          news.push({ reference, state: "missing", title: null });
        }
      }
    } catch (err) {
      if (err instanceof Stopped) return [];
      if (!(err instanceof GitHubRefusal)) throw err;
      this.fail(session, err);
      if (news.length || needsSomebody(err.problem)) return news;
      throw err.problem === "wait" ? new SlowDown(Math.ceil(err.wait / SECOND)) : new DeliveryError(err.message);
    }
    return news;
  }

  // --- Asking -------------------------------------------------------------------------------------

  /** A pause that is further away than any is from a clock that was ahead. */
  private rests = ({ pausedUntil }: Connection, now: number) => pausedUntil !== null && pausedUntil.getTime() > now && pausedUntil.getTime() <= now + DAY;

  /** Whether its person is in the space and can sign in. */
  private isUsable(db: DbLike, { userId }: Token, workspaceId: string): boolean {
    if (!getWorkspaceRole(db, userId, workspaceId)) return false;
    return db.select({ disabled: users.disabled }).from(users).where(eq(users.id, userId)).get()?.disabled === false;
  }

  /**
   * "no_token": there is none that may be used. It is its person's, and no longer used once they have left the space or can't sign in.
   * "secret": there is one, but this server can't read it.
   */
  private session(
    { id, workspaceId, repositoryId, name }: Connection,
    token: Token | null,
    signal: AbortSignal,
    until: number,
  ): Session | "no_token" | "secret" {
    if (!token || !this.isUsable(this.app.db, token, workspaceId)) return "no_token";
    const secret = decryptSecret(this.key, token.token);
    return secret === null ? "secret" : { id, workspaceId, repositoryId, name, token: secret, sealed: token.token, signal, until, links: 0 };
  }

  /** A change of what is known, while the connection is still the one that was asked. */
  private write<T>({ id, sealed, signal }: Session, run: (tx: DbLike, connection: Connection, token: Token) => T): T {
    signal.throwIfAborted();
    return this.app.db.transaction(
      (tx) => {
        const found = this.find(tx, id);
        if (found?.token?.token !== sealed || !this.isUsable(tx, found.token, found.connection.workspaceId)) throw new Stopped();
        if (!this.app.spaceFeatures.isOn(tx, PRODUCT_MANAGEMENT, found.connection.workspaceId)) throw new Stopped();
        return run(tx, found.connection, found.token);
      },
      { behavior: "immediate" },
    );
  }

  private set(session: Session, values: Partial<Connection>) {
    this.write(session, (tx) => void tx.update(githubConnections).set(values).where(byId(session.id)).run());
  }

  private async get(session: Session, path: string, etag: string | null = null): Promise<GitHubAnswer> {
    // Asked before each request: a round takes over a minute at times, and its person can lose the space meanwhile.
    const token = this.find(this.app.db, session.id)?.token;
    if (token?.token !== session.sealed || !this.isUsable(this.app.db, token, session.workspaceId)) throw new Stopped();
    const answer = await askGitHub(this.app.config.githubApiUrl, session.token, path, { etag, signal: session.signal });
    session.expiresAt = answer.expiresAt ?? session.expiresAt;
    return answer;
  }

  /** One round of one connection. Fails only if it was stopped: what GitHub refuses is noted with the connection. */
  async ask(id: string, signal: AbortSignal) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      await this.round(id, signal);
    } catch (err) {
      if (!(err instanceof Stopped)) throw err;
    } finally {
      this.busy.delete(id);
    }
  }

  private async round(id: string, signal: AbortSignal) {
    const found = this.find(this.app.db, id);
    const now = Date.now();
    if (!found) return;
    const { connection } = found;
    if (!found.token && connection.problem === "no_token") return;
    const session = this.session(connection, found.token, signal, now + ENOUGH);
    // Also while it rests: the token of somebody who has left goes now.
    if (session === "no_token") return this.withoutToken(id);
    if (session === "secret") return this.unreadable(id);
    await this.catchUp(session);
    if (this.rests(connection, now)) return;
    this.set(session, { askedAt: new Date(now) });
    try {
      if (await this.readChanged(session, connection)) await this.readOpen(session);
      this.write(session, (tx, before, { warnedOf, ...token }) => {
        const answered = { answeredAt: new Date(), problem: null, failures: 0, pausedUntil: null };
        tx.update(githubConnections).set(answered).where(byId(id)).run();
        const expiresAt = session.expiresAt ?? token.expiresAt;
        const warn = expiresAt !== null && expiresAt.getTime() - Date.now() < WARN_BEFORE && warnedOf?.getTime() !== expiresAt.getTime();
        tx.update(githubTokens)
          .set({ expiresAt, ...(warn && { warnedOf: expiresAt }) })
          .where(eq(githubTokens.connectionId, id))
          .run();
        if (warn) this.tell(tx, before, { expiresAt });
      });
    } catch (err) {
      if (!(err instanceof GitHubRefusal)) throw err;
      return this.fail(session, err);
    }
    // New, or repaired: links that were there before are looked through, now that most of them can be answered from the table.
    if (connection.answeredAt === null || needsSomebody(connection.problem)) this.app.linkProviders.again(GITHUB, connection.workspaceId);
  }

  private fail(session: Session, { problem, wait }: GitHubRefusal) {
    try {
      this.write(session, (tx, connection) => {
        const { failures } = connection;
        const pause = Math.max(wait, TRY_AGAIN[problem] ?? PAUSES[Math.min(failures, PAUSES.length - 1)]!);
        tx.update(githubConnections)
          // What needs somebody is still so when GitHub doesn't answer for a moment, and isn't told again after that.
          .set({
            problem: needsSomebody(connection.problem) && connection.problem !== "secret" && !needsSomebody(problem) ? connection.problem : problem,
            failures: failures + 1,
            pausedUntil: new Date(Date.now() + pause),
          })
          .where(byId(session.id))
          .run();
        if (needsSomebody(problem) && !needsSomebody(connection.problem)) this.tell(tx, connection);
      });
    } catch (err) {
      if (err instanceof Stopped) return;
      throw err;
    }
    this.app.log.warn({ connection: session.id, problem }, "GitHub doesn't tell of a connected repository");
  }

  /**
   * The server has another `APP_SECRET` than when it was entered. The token stays: with the right one it can be read again, and then the
   * next round goes on by itself. Nothing is asked until then.
   */
  private unreadable(id: string) {
    this.app.db.transaction(
      (tx) => {
        const connection = this.find(tx, id)?.connection;
        if (!connection || connection.problem === "secret" || !this.app.spaceFeatures.isOn(tx, PRODUCT_MANAGEMENT, connection.workspaceId)) return;
        tx.update(githubConnections).set({ problem: "secret", pausedUntil: null }).where(byId(id)).run();
        if (!needsSomebody(connection.problem)) this.tell(tx, connection);
      },
      { behavior: "immediate" },
    );
  }

  /** Nobody's token is left, or whoever entered it has gone: then it goes, too. */
  private withoutToken(id: string) {
    const { db } = this.app;
    const had = db.transaction(
      (tx) => {
        const found = this.find(tx, id);
        if (!found || !this.app.spaceFeatures.isOn(tx, PRODUCT_MANAGEMENT, found.connection.workspaceId)) return false;
        if (found.token) erase(tx, [id]);
        if (found.connection.problem === "no_token") return false;
        tx.update(githubConnections).set({ problem: "no_token", pausedUntil: null }).where(byId(id)).run();
        if (!needsSomebody(found.connection.problem)) this.tell(tx, found.connection);
        return !!found.token;
      },
      { behavior: "immediate" },
    );
    if (had) this.sweep();
  }

  /**
   * Tells the owners of the space that a token ends soon, or that a repository can't be read; or somebody (`replaced`) that another owner's
   * token has taken the place of theirs. A notice is about a page: that is the work
   * items of a tracker, else any page of the space. It names no repository, as all who can read that page may read it.
   */
  private tell(tx: DbLike, { id, workspaceId }: Pick<Connection, "id" | "workspaceId">, { expiresAt, replaced }: { expiresAt?: Date; replaced?: string } = {}) {
    const owners = sql`SELECT DISTINCT user_id AS id FROM effective_workspace_members WHERE workspace_id = ${workspaceId} AND role = 'owner'`;
    const userIds = replaced ? [replaced] : tx.all<{ id: string }>(owners).map((owner) => owner.id);
    const pageId = tx
      .all<{ id: string }>(
        sql`SELECT p.id FROM ${pages} p LEFT JOIN tracker_databases d ON d.database_id = p.id AND d.part = 'items'
            WHERE p.workspace_id = ${workspaceId} AND p.deleted_at IS NULL AND (d.database_id IS NOT NULL OR p.parent_id IS NULL)
            ORDER BY d.database_id IS NULL, p.created_at LIMIT 20`,
      )
      .find((page) => userIds.some((userId) => getPageRole(tx, userId, page.id)))?.id;
    if (!pageId) return;
    this.app.spaceFeatures.notify(tx, PRODUCT_MANAGEMENT, TOKEN_NOTICE, {
      pageId,
      userIds,
      about: replaced ? `${id} replaced` : id,
      text: (say, locale) => {
        if (replaced) return say("github.notice.replaced");
        if (!expiresAt) return say("github.notice.stopped");
        return say("github.notice.ends", { date: dateTimeFormat({ dateStyle: "long", timeZone: "UTC" }, intlLocale(locale, null)).format(expiresAt) });
      },
    });
  }

  /** Whether the repository is the one that was connected, and what it is called now. */
  private async meet(session: Session) {
    const found = repositoryOf((await this.get(session, addressOf(session.name))).body);
    if (!found) throw new GitHubRefusal("unreachable");
    // Renamed, and another one has its name since.
    if (found.id !== session.repositoryId) throw new GitHubRefusal("gone");
    session.name = found.name;
    session.met = true;
    this.write(session, (tx, { name, formerNames }) => {
      const [before, now] = [name.toLowerCase(), found.name.toLowerCase()];
      tx.update(githubConnections)
        .set({
          name: found.name,
          formerNames: [...new Set([...formerNames, before])].filter((one) => one !== now),
          private: found.private,
          defaultBranch: found.defaultBranch,
        })
        .where(byId(session.id))
        .run();
    });
  }

  /** A page of its pull requests. Null: nothing changed since the ETag. */
  private async list(session: Session, query: Record<string, string>, page: number, etag: string | null) {
    const asked = new URLSearchParams({ ...query, per_page: String(PAGE_SIZE), page: String(page) });
    for (let again = false; ; again = true) {
      const answer = await this.get(session, `${addressOf(session.name)}/pulls?${asked.toString()}`, etag);
      const body = answer.body ?? [];
      if (!Array.isArray(body)) throw new GitHubRefusal("unreachable");
      const items = body.flatMap((one) => itemOf(one, "pull") ?? []);
      if (!answer.moved && items.every((item) => item.repositoryId === session.repositoryId))
        return answer.body === null ? null : { items, isLast: body.length < PAGE_SIZE, answer };
      // It has another name now, or another one has its name.
      if (again) throw new GitHubRefusal("gone");
      await this.meet(session);
    }
  }

  /** Whether another page is asked for in this round. */
  private goesOn({ until }: Session, { left, freshIn }: GitHubAnswer): boolean {
    if (left < RESERVE) throw new GitHubRefusal("wait", freshIn);
    return Date.now() < until;
  }

  /**
   * What changed since the last time, newest first. Where it got to is written down after each page, and the place up to which everything
   * was read moves on with the last one. What changes meanwhile comes to the top, so it is after that place. True: it came to the end.
   */
  private async readChanged(session: Session, { readUntil, reading, etag }: Connection): Promise<boolean> {
    // One page again after a stop, in case some of the list went away meanwhile. From the first one on it is a new look.
    let page = Math.max(1, (reading.changed?.page ?? 1) - 1);
    let changed = page > 1 ? reading.changed : undefined;
    for (; ; page++) {
      const asked = Date.now();
      const found = await this.list(session, { state: "all", sort: "updated", direction: "desc" }, page, changed ? null : etag);
      if (!found) return true;
      const { items, isLast, answer } = found;
      changed ??= { top: Math.max(readUntil?.getTime() ?? 0, ...items.map(({ updatedAt }) => updatedAt.getTime())), etag: answer.etag, page };
      // Those of the same second as well: one of them may have changed after it was read.
      const news = readUntil ? items.filter(({ updatedAt }) => updatedAt >= readUntil) : items;
      // The others too: a change can come into the list a moment after a later one.
      await this.take(session, items, asked);
      const isDone = isLast || news.length < items.length || (!readUntil && page >= FIRST_PAGES);
      const { top, etag: first } = changed;
      this.write(session, (tx, { reading: { open } }) => {
        const values = isDone
          ? { readUntil: new Date(top), etag: first, reading: { open } }
          : { reading: { open, changed: { top, etag: first, page: page + 1 } } };
        tx.update(githubConnections).set(values).where(byId(session.id)).run();
      });
      if (isDone) return true;
      if (!this.goesOn(session, answer)) return false;
    }
  }

  /** Once a day all open ones, in case something was missed, and whether the repository is still the same. */
  private async readOpen(session: Session) {
    const { db } = this.app;
    const { openCheckedAt, reading } = this.find(db, session.id)?.connection ?? {};
    if (openCheckedAt && Math.abs(Date.now() - openCheckedAt.getTime()) < DAY) return;
    await this.meet(session);
    const since = reading?.open?.since ?? Date.now();
    const note = (open?: GitHubReading["open"]) =>
      this.write(session, (tx, { reading: { changed } }) => {
        const values = { reading: { changed, open }, ...(!open && { openCheckedAt: new Date() }) };
        tx.update(githubConnections).set(values).where(byId(session.id)).run();
      });
    for (let page = Math.max(1, (reading?.open?.page ?? 1) - 1); page <= MAX_OPEN_PAGES; page++) {
      const asked = Date.now();
      // Oldest first: new ones don't move the others.
      const found = await this.list(session, { state: "open", sort: "created", direction: "asc" }, page, null);
      await this.take(session, found!.items, asked);
      if (found!.isLast) {
        // Known as open, and not among them: closed without a word, or gone.
        const unseen = db
          .select({ number: githubItems.number })
          .from(githubItems)
          .where(
            and(eq(githubItems.connectionId, session.id), eq(githubItems.open, true), eq(githubItems.kind, "pull"), lt(githubItems.seenAt, new Date(since))),
          )
          .limit(PAGE_SIZE)
          .all();
        for (const { number } of unseen)
          if (!(await this.look(session, number, "pull", null)))
            this.write(session, (tx) =>
              tx
                .delete(githubItems)
                .where(and(eq(githubItems.connectionId, session.id), eq(githubItems.number, number)))
                .run(),
            );
        break;
      }
      note({ since, page: page + 1 });
      if (!this.goesOn(session, found!.answer)) return;
    }
    note();
  }

  /**
   * One pull request or issue, which is stored. GitHub counts them together and leads from the address of one to the other, so both are
   * tried. Null: it can't be read.
   */
  private async look(session: Session, number: number, kind: GitHubItem["kind"], etag: string | null): Promise<Item | null> {
    for (const what of kind === "pull" ? (["pull", "issue"] as const) : (["issue", "pull"] as const)) {
      for (let again = false; ; again = true) {
        const asked = Date.now();
        let answer: GitHubAnswer;
        try {
          answer = await this.get(session, `${addressOf(session.name)}/${what === "pull" ? "pulls" : "issues"}/${number}`, what === kind ? etag : null);
        } catch (err) {
          // Issues need a right of their own, which a token needn't have.
          if (err instanceof GitHubRefusal && (err.problem === "gone" || err.problem === "rights")) break;
          throw err;
        }
        const item = answer.body === null ? null : itemOf(answer.body, what);
        const isElsewhere = answer.moved || (item?.kind === "pull" && item.repositoryId !== session.repositoryId);
        if (isElsewhere && !again) {
          await this.meet(session);
          continue;
        }
        if (isElsewhere || (what === "issue" && isPullRequest(answer.body))) break;
        const known = and(eq(githubItems.connectionId, session.id), eq(githubItems.number, number));
        if (answer.body === null) return this.app.db.select().from(githubItems).where(known).get() ?? null;
        if (item?.number !== number) throw new GitHubRefusal("unreachable");
        // An issue doesn't say which repository it is in, and another one can have the name by now.
        if (what === "issue" && !session.met) await this.meet(session);
        this.follow(session, (keep) => void keep(item, asked, what === "issue" ? answer.etag : null));
        return item;
      }
    }
    return null;
  }

  /** Stores a page of them, and changes the links: a few at a time, so that open pages are told of each. */
  private async take(session: Session, found: FoundItem[], asked: number) {
    // The merged ones last, in the order of their merges: what is merged waits for the others as they are now, not as they were a round ago.
    const items = [...found].sort((a, b) => (a.mergedAt?.getTime() ?? 0) - (b.mergedAt?.getTime() ?? 0));
    for (let from = 0; from < items.length;) {
      this.follow(session, (keep) => {
        for (const end = from + TOGETHER; from < items.length && from < end && session.links < LINKS_AT_ONCE; from++)
          session.links += keep(items[from]!, asked);
      });
      await this.breathe(session);
    }
  }

  /** After many links: open pages are told of each, if they aren't too many at once. */
  private async breathe(session: Session) {
    if (session.links < LINKS_AT_ONCE) return;
    session.links = 0;
    await sleep(200, undefined, { signal: session.signal });
  }

  /** Stores some of them in one transaction. What answers a changed item, such as an automation, hears of it when it is stored. */
  private follow(session: Session, run: (keep: (item: FoundItem, asked: number, etag?: string | null) => number) => void) {
    const moved = this.write(session, (tx, connection, { userId }) => {
      const following = new Following(this.app, tx, connection, userId);
      run((item, asked, etag = null) => this.keep(tx, connection, following, item, asked, etag));
      return following.moved;
    });
    for (const change of moved)
      this.app.automations.rowChanged(change, 0).catch((err: unknown) => this.app.log.error({ err }, "Automations could not follow a pull request"));
  }

  /**
   * One pull request or issue as it is at GitHub. What follows from a change belongs here, in the same transaction: the links to it do, and
   * the items it names. Gives the number of links that changed.
   */
  private keep(tx: DbLike, connection: Connection, following: Following, item: FoundItem, asked: number, etag: string | null): number {
    const before = tx
      .select()
      .from(githubItems)
      .where(and(eq(githubItems.connectionId, connection.id), eq(githubItems.number, item.number)))
      .get();
    // Of two answers the one that was given later can come first.
    if (before && before.updatedAt > item.updatedAt) return 0;
    const { number, kind, title, description, open, reason, draft, branch, base, fork, createdAt, updatedAt, closedAt, mergedAt } = item;
    const values = {
      kind,
      title,
      description,
      open,
      reason,
      draft,
      branch,
      base,
      fork,
      createdAt,
      updatedAt,
      closedAt,
      mergedAt,
      seenAt: new Date(asked),
      etag,
    };
    tx.insert(githubItems)
      .values({ connectionId: connection.id, number, ...values })
      .onConflictDoUpdate({ target: [githubItems.connectionId, githubItems.number], set: values })
      .run();
    const news = newsOf(connection, item);
    const was = before && newsOf(connection, before);
    const made = following.link(before, item);
    const isSame = was?.state === news.state && was.title === news.title && was.kind === news.kind;
    const changed = isSame && !made ? 0 : this.app.linkProviders.linksChanged(tx, GITHUB, news, [connection.workspaceId], new Date(asked));
    following.move(before, item, item.intoDefault);
    return changed;
  }

  /**
   * Projects that were connected since: what is stored is gone through for their keys. Links only, as all of that happened before. It begins again
   * after a stop.
   */
  private async catchUp(session: Session) {
    const waiting = this.app.db
      .select({ id: githubProjects.projectId })
      .from(githubProjects)
      .where(and(eq(githubProjects.connectionId, session.id), eq(githubProjects.looked, false)))
      .all();
    if (!waiting.length) return;
    const only = new Set(waiting.map(({ id }) => id));
    for (let after = 0; ;) {
      const isDone = this.write(session, (tx, connection, { userId }) => {
        const following = new Following(this.app, tx, connection, userId, only);
        const items = tx
          .select()
          .from(githubItems)
          .where(and(eq(githubItems.connectionId, session.id), eq(githubItems.kind, "pull"), gt(githubItems.number, after)))
          .orderBy(asc(githubItems.number))
          .limit(TOGETHER)
          .all();
        for (const item of items) {
          after = item.number;
          const made = following.link(undefined, item);
          if (made) this.app.linkProviders.linksChanged(tx, GITHUB, newsOf(connection, item), [connection.workspaceId], item.seenAt);
          session.links += made;
        }
        if (items.length === TOGETHER) return false;
        tx.update(githubProjects)
          .set({ looked: true })
          .where(and(eq(githubProjects.connectionId, session.id), inArray(githubProjects.projectId, [...only])))
          .run();
        return true;
      });
      if (isDone || Date.now() > session.until) return;
      await this.breathe(session);
      // Others get their answers in between.
      await new Promise((next) => setImmediate(next));
    }
  }

  // --- By itself ----------------------------------------------------------------------------------

  readonly timer: FeatureTimer = {
    name: TIMER,
    label: () => t("github.asking"),
    every: EVERY,
    seconds: SECONDS,
    run: ({ signal }, { workspaceId }) =>
      inLanes(this.in(this.app.db, workspaceId), async ({ id }) => {
        try {
          await this.ask(id, signal);
        } catch (err) {
          signal.throwIfAborted();
          this.app.log.error({ err, connection: id }, "A round of a GitHub connection stumbled");
        }
      }),
  };

  /** The first round of a connection, or the first one with another token: nobody waits three minutes for it. */
  readonly job: FeatureJob<{ connectionId: string }> = {
    name: ASK,
    label: () => t("github.asking"),
    // Nothing is sent that GitHub would do twice.
    reach: "inside",
    seconds: SECONDS,
    run: ({ decision, signal }) => this.ask(decision.connectionId, signal),
  };

  // --- Settings -----------------------------------------------------------------------------------

  connections(db: DbLike, { userId, workspaceId }: Pick<FeatureUse, "userId" | "workspaceId">): { connections: GitHubConnection[] } {
    const isOwner = getWorkspaceRole(db, userId, workspaceId) === "owner";
    const lines = db
      .select({ connection: githubConnections, expiresAt: githubTokens.expiresAt, ownerId: users.id, owner: users.name })
      .from(githubConnections)
      .leftJoin(githubTokens, eq(githubTokens.connectionId, githubConnections.id))
      .leftJoin(users, eq(users.id, githubTokens.userId))
      .where(eq(githubConnections.workspaceId, workspaceId))
      .orderBy(asc(githubConnections.name))
      .all();
    const iso = (date: Date | null) => date?.toISOString() ?? null;
    const projects = isOwner && lines.length ? projectsOf(db, workspaceId, projectChoices(db, userId, workspaceId)) : undefined;
    return {
      connections: lines.map(({ connection: { id, name, titles, askedAt, answeredAt, pausedUntil, ...one }, expiresAt, ownerId, owner }) => {
        const problem = owner === null ? "no_token" : one.problem;
        return {
          id,
          repository: name,
          ...(isOwner && {
            details: {
              ...{ private: one.private, titles, problem },
              token: owner === null ? null : { owner, isOwn: ownerId === userId, expiresAt: iso(expiresAt) },
              ...{ askedAt: iso(askedAt), answeredAt: iso(answeredAt), nextAt: problem && iso(pausedUntil) },
              projects: projects?.get(id) ?? [],
            },
          }),
        };
      }),
    };
  }

  /** Whether a token can read a repository, before it is stored. It is asked nothing but GET. */
  private async check(userId: string, name: string, token: string) {
    // Classic tokens reach everything of a person, and those that reach a private repository can write there.
    if (!/^github_pat_\w{10,400}$/.test(token)) throw new HttpError(400, "github_token_kind", t("github.error.kind"));
    if (!this.checks(userId)) throw new HttpError(429, "too_many_requests", t("error.tooManyRequests"));
    const api = this.app.config.githubApiUrl;
    try {
      const answer = await askGitHub(api, token, addressOf(name));
      const found = repositoryOf(answer.body);
      if (!found) throw new GitHubRefusal("unreachable");
      if (answer.scopes) throw new HttpError(400, "github_token_kind", t("github.error.kind"));
      await askGitHub(api, token, `${addressOf(found.name)}/pulls?state=all&per_page=1`);
      return { ...found, expiresAt: answer.expiresAt ?? null };
    } catch (err) {
      if (!(err instanceof GitHubRefusal)) throw err;
      if (err.problem === "wait") throw new HttpError(429, "too_many_requests", t("github.error.wait"));
      if (err.problem === "unreachable") throw new HttpError(502, "github_unreachable", t("github.error.unreachable"));
      if (err.problem === "gone") throw new HttpError(400, "github_not_found", t("github.error.gone", { repository: name }));
      throw new HttpError(400, `github_token_${err.problem}`, t(err.problem === "rights" ? "github.error.rights" : "github.error.token"));
    }
  }

  /** A change by an owner: the question is asked again, as GitHub was waited for. */
  private change<T>(use: FeatureUse, req: FastifyRequest, what: string, run: (tx: DbLike) => T): T {
    return this.app.db.transaction(
      (tx) => {
        this.app.spaceFeatures.requireSpace(tx, use.userId, PRODUCT_MANAGEMENT, use.workspaceId, "full");
        this.note(tx, req, use.workspaceId, what);
        return run(tx);
      },
      { behavior: "immediate" },
    );
  }

  private store(tx: DbLike, { userId, workspaceId }: FeatureUse, connectionId: string, token: string, expiresAt: Date | null) {
    const before = this.find(tx, connectionId)?.token?.userId;
    erase(tx, [connectionId]);
    if (before && before !== userId) this.tell(tx, { id: connectionId, workspaceId }, { replaced: before });
    tx.insert(githubTokens)
      .values({ connectionId, userId, token: encryptSecret(this.key, token), expiresAt })
      .run();
    this.startAsking(tx, workspaceId, connectionId);
  }

  /** At once, and not with the next round. */
  private startAsking(tx: DbLike, workspaceId: string, connectionId: string) {
    this.app.spaceFeatures.startJob(tx, PRODUCT_MANAGEMENT, ASK, { connectionId }, { workspaceId }, { order: `github ${connectionId}` });
  }

  /**
   * After a token was deleted: the log of writes still has the page as it was. Whoever reads the database at the moment, such as a
   * backup, isn't waited for, as the whole server would wait: `tidy` tries again then.
   */
  private sweep() {
    const { $client } = this.app.db;
    const wait = $client.pragma("busy_timeout", { simple: true }) as number;
    $client.pragma("busy_timeout = 0");
    try {
      const [done] = $client.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
      this.isUnswept = done?.busy !== 0;
    } catch {
      this.isUnswept = true;
    } finally {
      $client.pragma(`busy_timeout = ${wait}`);
    }
  }

  /**
   * In the transaction in which somebody leaves a space: their token for it goes with them, also where the feature is off. The next round
   * tells the owners.
   */
  forgetLeavers(tx: DbLike) {
    const gone = tx.all<{ id: string }>(sql`
      SELECT t.connection_id AS id FROM ${githubTokens} t
      JOIN ${githubConnections} c ON c.id = t.connection_id JOIN ${users} u ON u.id = t.user_id
      WHERE u.disabled <> 0 OR NOT EXISTS (
        SELECT 1 FROM effective_workspace_members m WHERE m.workspace_id = c.workspace_id AND m.user_id = t.user_id
      )`);
    if (!gone.length) return;
    erase(
      tx,
      gone.map(({ id }) => id),
    );
    this.isUnswept = true;
  }

  /** Every minute (index.ts), whether the feature is on anywhere or not: a membership can also end with a group, a team or an account. */
  tidy() {
    this.app.db.transaction((tx) => this.forgetLeavers(tx), { behavior: "immediate" });
    if (this.isUnswept) this.sweep();
  }

  // --- Somebody's own tokens, whatever they may do in the space and whether the feature is on there ---

  tokensOf(userId: string): GitHubOwnToken[] {
    return this.app.db
      .select({ connectionId: githubConnections.id, repository: githubConnections.name, space: workspaces.name })
      .from(githubTokens)
      .innerJoin(githubConnections, eq(githubConnections.id, githubTokens.connectionId))
      .innerJoin(workspaces, eq(workspaces.id, githubConnections.workspaceId))
      .where(eq(githubTokens.userId, userId))
      .orderBy(asc(githubConnections.name))
      .all();
  }

  deleteToken(userId: string, req: FastifyRequest, connectionId: string) {
    this.app.db.transaction(
      (tx) => {
        const found = this.find(tx, connectionId);
        if (found?.token?.userId !== userId) throw notFound();
        erase(tx, [connectionId]);
        this.note(tx, req, found.connection.workspaceId, "token_deleted");
      },
      { behavior: "immediate" },
    );
    this.sweep();
  }

  /** In the activity log, without the repository's name: only members of the space hear of it. */
  private note(tx: DbLike, req: FastifyRequest, workspaceId: string, what: string) {
    const space = tx.select({ name: workspaces.name }).from(workspaces).where(eq(workspaces.id, workspaceId)).get()!;
    const target = { type: "workspace" as const, id: workspaceId, label: space.name };
    audit(tx, req, { action: "workspace.feature_set", target, details: { feature: PRODUCT_MANAGEMENT, github: what } }, { atomic: true });
  }

  async connect(use: FeatureUse, req: FastifyRequest) {
    const { repository, token, titles } = parseBody(connectGitHubInput, req.body);
    const name = gitHubRepository(repository);
    if (!name) throw new HttpError(400, "github_repository", t("github.error.repository"));
    const found = await this.check(use.userId, name, token);
    this.change(use, req, "connected", (tx) => {
      const there = this.in(tx, use.workspaceId);
      if (there.some(({ repositoryId }) => repositoryId === found.id))
        throw new HttpError(409, "github_connected", t("github.error.connected", { repository: found.name }));
      if (there.length >= GITHUB_CONNECTIONS_MAX) throw new HttpError(409, "too_many_connections", t("github.error.full", { max: GITHUB_CONNECTIONS_MAX }));
      const id = randomUUID();
      const { id: repositoryId, name, private: closed, defaultBranch } = found;
      tx.insert(githubConnections).values({ id, workspaceId: use.workspaceId, repositoryId, name, private: closed, defaultBranch, titles }).run();
      this.store(tx, use, id, token, found.expiresAt);
    });
    return this.connections(this.app.db, use);
  }

  async update(use: FeatureUse, req: FastifyRequest, id: string) {
    const { token, titles } = parseBody(changeGitHubInput, req.body);
    const before = this.find(this.app.db, id)?.connection;
    if (!before) throw notFound();
    const found = token === undefined ? null : await this.check(use.userId, before.name, token);
    if (found && found.id !== before.repositoryId) throw new HttpError(400, "github_not_found", t("github.error.gone", { repository: before.name }));
    const shown = this.change(use, req, "changed", (tx) => {
      const now = this.find(tx, id)?.connection;
      if (!now) throw notFound();
      if (found) {
        tx.update(githubConnections).set({ problem: null, failures: 0, pausedUntil: null, answeredAt: null }).where(byId(id)).run();
        this.store(tx, use, id, token!, found.expiresAt);
      }
      if (titles === undefined || titles === now.titles) return false;
      // They are read with somebody's token. Another owner may not be able to read them on GitHub, and can't decide that for them.
      if (titles && this.find(tx, id)?.token?.userId !== use.userId) throw new HttpError(409, "github_titles", t("github.error.titles"));
      tx.update(githubConnections).set({ titles }).where(byId(id)).run();
      // The titles go now, and not with the next answer. An answer that is under way counts for nothing.
      if (!titles) this.release(tx, now);
      return true;
    });
    if (found) this.sweep();
    if (shown) this.app.linkProviders.again(GITHUB, use.workspaceId);
    return this.connections(this.app.db, use);
  }

  /** Connects a project with a repository, or changes what its pull requests do there. */
  setProject(use: FeatureUse, req: FastifyRequest, id: string, projectId: string) {
    const rule: GitHubRule = parseBody(gitHubRuleInput, req.body);
    this.change(use, req, "projects_changed", (tx) => {
      const project = projectChoices(tx, use.userId, use.workspaceId).find((choice) => choice.id === projectId);
      if (!project || !this.find(tx, id)) throw notFound();
      const mine = eq(githubProjects.connectionId, id);
      const there = tx.select().from(githubProjects).where(mine).all();
      const before = there.find((one) => one.projectId === projectId);
      // One that was deleted since may stay as it is: it does nothing.
      const isKnown = (to: string | null, had?: string | null) => to === null || to === had || project.statuses.some((status) => status.id === to);
      if (!isKnown(rule.opened, before?.opened) || !isKnown(rule.merged, before?.merged)) throw new HttpError(400, "github_status", t("github.error.status"));
      if (!before && there.length >= GITHUB_PROJECTS_MAX)
        throw new HttpError(409, "too_many_projects", t("github.error.projects", { max: GITHUB_PROJECTS_MAX }));
      tx.insert(githubProjects)
        .values({ connectionId: id, projectId, ...rule })
        .onConflictDoUpdate({ target: [githubProjects.connectionId, githubProjects.projectId], set: rule })
        .run();
      if (!before) this.startAsking(tx, use.workspaceId, id);
    });
    return this.connections(this.app.db, use);
  }

  /** Links that were made stay. */
  removeProject(use: FeatureUse, req: FastifyRequest, id: string, projectId: string) {
    this.change(use, req, "projects_changed", (tx) => {
      const { changes } = tx
        .delete(githubProjects)
        .where(and(eq(githubProjects.connectionId, id), eq(githubProjects.projectId, projectId)))
        .run();
      if (!changes) throw notFound();
    });
    return this.connections(this.app.db, use);
  }

  disconnect(use: FeatureUse, req: FastifyRequest, id: string) {
    this.change(use, req, "disconnected", (tx) => {
      const connection = this.find(tx, id)?.connection;
      if (!connection) throw notFound();
      erase(tx, [id]);
      tx.delete(githubConnections).where(byId(id)).run();
      this.release(tx, connection);
    });
    this.sweep();
    return this.connections(this.app.db, use);
  }

  private release(tx: DbLike, connection: Connection) {
    this.app.linkProviders.release(tx, GITHUB, connection.workspaceId, (reference) => reference.startsWith(`${connection.repositoryId}#`));
  }
}

// --- For the feature (product-management.ts) ---

const made = new WeakMap<FastifyInstance, GitHub>();
/** That of this server. */
export function gitHubOf(app: FastifyInstance): GitHub {
  let github = made.get(app);
  if (!github) made.set(app, (github = new GitHub(app)));
  return github;
}

export const gitHubNotices: readonly FeatureNoticeKind[] = [{ kind: TOKEN_NOTICE, label: () => t("github.notice.kind") }];

const connection: Thing = (db, id) => db.select({ workspaceId: githubConnections.workspaceId }).from(githubConnections).where(byId(id)).get()?.workspaceId;
const parameter = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;
const idIn = (req: FastifyRequest) => parameter(req, "connectionId");

export const gitHubRoutes: readonly FeatureRoute[] = [
  {
    // Which repositories are connected, for the members of the space. The rest is for its owners.
    method: "GET",
    path: "/spaces/:spaceId/github",
    things: { spaceId: "space" },
    role: "viewer",
    handler: (use, req) => gitHubOf(req.server).connections(req.server.db, use),
  },
  {
    method: "POST",
    path: "/spaces/:spaceId/github",
    things: { spaceId: "space" },
    role: "full",
    handler: (use, req) => gitHubOf(req.server).connect(use, req),
  },
  {
    method: "PATCH",
    path: "/github/:connectionId",
    things: { connectionId: connection },
    role: "full",
    handler: (use, req) => gitHubOf(req.server).update(use, req, idIn(req)),
  },
  {
    method: "DELETE",
    path: "/github/:connectionId",
    things: { connectionId: connection },
    role: "full",
    handler: (use, req) => gitHubOf(req.server).disconnect(use, req, idIn(req)),
  },
  {
    // What can be connected with a repository, and what the items of each can be set to.
    method: "GET",
    path: "/spaces/:spaceId/github/projects",
    things: { spaceId: "space" },
    role: "full",
    handler: (use, req): { projects: GitHubProjectChoice[] } => ({ projects: projectChoices(req.server.db, use.userId, use.workspaceId) }),
  },
  {
    method: "PUT",
    path: "/github/:connectionId/projects/:projectId",
    things: { connectionId: connection, projectId: "page" },
    role: "full",
    handler: (use, req) => gitHubOf(req.server).setProject(use, req, idIn(req), parameter(req, "projectId")),
  },
  {
    method: "DELETE",
    path: "/github/:connectionId/projects/:projectId",
    things: { connectionId: connection, projectId: "page" },
    role: "full",
    handler: (use, req) => gitHubOf(req.server).removeProject(use, req, idIn(req), parameter(req, "projectId")),
  },
  {
    // For the cards of a board.
    method: "GET",
    path: "/databases/:databaseId/pull-requests",
    things: { databaseId: "page" },
    role: "viewer",
    handler: (use, req) => pullsIn(req.server.db, use.userId, parameter(req, "databaseId")),
  },
  {
    // The last ones, to link one by hand.
    method: "GET",
    path: "/pages/:pageId/pull-requests",
    things: { pageId: "page" },
    role: "editor",
    handler: (use, req): { pulls: PullChoice[] } => ({ pulls: lastPulls(req.server.db, req.server.linkProviders, use.userId, parameter(req, "pageId")) }),
  },
];
