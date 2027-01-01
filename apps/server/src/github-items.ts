import { offeredOptions, statusGroupOf, type DatabaseProperty } from "@nibloft/shared";
import { GITHUB, PULL_STATES, type GitHubProject, type GitHubProjectChoice, type PullChoice, type PullOfItem, type PullsOfItems } from "@nibloft/shared/github";
import { keysOfPull, type KeyInPull } from "@nibloft/shared/pull-keys";
import { taskColumns } from "@nibloft/shared/task-columns";
import { and, asc, desc, eq, isNotNull, sql, type SQL } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { rowSnapshot, type RowChange } from "./automations.js";
import { newOperation } from "./change-context.js";
import { liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { externalLinks, githubConnections, githubItems, githubProjects, pages } from "./db/schema.js";
import { numberIn, referenceOf, repositoryIn, stateOf } from "./github-api.js";
import { HttpError, notFound } from "./http.js";
import { keyColumn, projectKey } from "./item-keys.js";
import { rowsOfKeys, type RowOfKey } from "./key-lookup.js";
import type { LinkProviders } from "./link-providers.js";
import { assertUnlocked } from "./locks.js";
import { databaseAccess, getWorkspaceRole, requirePageRole } from "./permissions.js";
import { recordChanges } from "./row-changes.js";
import { prepareRowEdit, requireRow, writeRowEdit } from "./row-creation.js";
import { trackersIn, type ResolvedPart } from "./trackers.js";
import { addKnownLink } from "./web-links.js";

/**
 * What pull requests have to do with the items of a tracker: which projects a repository is connected with, the links that follow from
 * the keys in them, the status that follows from opening and merging, and what people are told of them on an item. What GitHub says comes from
 * github.ts, which calls this in the transaction that stores it. The rules: docs/TRACKER_CONTRACTS.md, "Pull requests and items".
 *
 * All that is done here by itself is done in the name of the person whose token the connection has, with the rights they have at that moment.
 */

type Connection = typeof githubConnections.$inferSelect;
type Rule = Pick<typeof githubProjects.$inferSelect, "opened" | "merged">;
/** A pull request as `github_items` has it, or as GitHub has just described it. */
type Pull = Omit<typeof githubItems.$inferSelect, "connectionId" | "seenAt" | "etag">;

const DAY = 24 * 60 * 60 * 1000;
/** What happened longer ago than this changes no status: people have gone on since (a token that had ended, a server that was off). */
const TOO_OLD = 7 * DAY;
/** Links an item can have while pull requests from forks add to them: anybody can open those, and a page has room for a limited number. */
const ROOM_FOR_FORKS = 30;
/** To choose from. */
const LAST_ONES = 30;

/** The work items of a tracker, and the projects of theirs that a repository is connected with. */
interface Place {
  items: ResolvedPart;
  projectColumn: DatabaseProperty;
  rules: Map<string, Rule>;
}

/** The trackers of a space that can have items of projects. */
const trackersWithProjects = (db: DbLike, workspaceId: string) =>
  trackersIn(db, workspaceId).flatMap(({ parts: { items, projects } }) => {
    const projectColumn = items?.columns["tracker.project"];
    return items && !items.pause && projects && !projects.pause && projectColumn ? { items, projects, projectColumn } : [];
  });

const among = (ids: Iterable<string>) => sql`(SELECT value FROM json_each(${JSON.stringify([...ids])}))`;

/** `only`: of these projects, for what is caught up with. */
function placesOf(db: DbLike, { id, workspaceId }: Pick<Connection, "id" | "workspaceId">, only?: ReadonlySet<string>): Place[] {
  const lines = db.select().from(githubProjects).where(eq(githubProjects.connectionId, id)).all();
  const rules = new Map(lines.flatMap((line) => (!only || only.has(line.projectId) ? [[line.projectId, line] as const] : [])));
  if (!rules.size) return [];
  return trackersWithProjects(db, workspaceId).flatMap(({ items, projects, projectColumn }) => {
    const here = db
      .select({ id: pages.id })
      .from(pages)
      .where(and(liveRowOf(projects.databaseId), sql`${pages.id} IN ${among(rules.keys())}`))
      .all();
    return here.length ? { items, projectColumn, rules: new Map(here.map(({ id }) => [id, rules.get(id)!])) } : [];
  });
}

/** An item that a pull request names, in a project that the repository is connected with. */
interface Named extends KeyInPull {
  pageId: string;
  place: Place;
  /** Of the project it is in now: an item that went to one without a connection is linked by its old key, and nothing else. */
  rule?: Rule;
}

function itemsNamed(db: DbLike, places: Place[], keys: readonly KeyInPull[]): Named[] {
  if (!keys.length) return [];
  return places.flatMap((place) => {
    const rows = rowsOfKeys(
      db,
      place.items.databaseId,
      place.projectColumn.id,
      keys.map(({ key }) => key),
    ).filter(({ givenBy, projectId }) => [givenBy, projectId].some((id) => id && place.rules.has(id)));
    return keys.flatMap(({ key, moves }) => {
      const row = theOne(rows.filter((one) => one.key === key));
      return row ? { key, moves, pageId: row.id, place, rule: row.projectId ? place.rules.get(row.projectId) : undefined } : [];
    });
  });
}

/** An old key of one item can be the key of another in a second ID column: then the one that has it now is meant. */
function theOne(rows: RowOfKey[]): RowOfKey | undefined {
  if (new Set(rows.map(({ id }) => id)).size < 2) return rows[0];
  const current = rows.filter((row) => row.current);
  return current.length === 1 ? current[0] : undefined;
}

/**
 * What a page is linked with at GitHub, as references. Also by the address of a member's link that is plain at the moment: all are for a short time after
 * titles were hidden.
 */
function pullsOfPage(db: DbLike, providers: LinkProviders, workspaceId: string, pageId: string): Set<string> {
  const lines = db.select().from(externalLinks).where(eq(externalLinks.pageId, pageId)).all();
  return new Set(
    lines.flatMap(({ provider, reference, url, byMember }) => {
      if (provider === GITHUB) return reference ?? [];
      const known = provider === null && byMember ? providers.recognise(db, workspaceId, url, true) : null;
      return known?.provider === GITHUB ? known.reference : [];
    }),
  );
}

const isReady = ({ open, draft }: Pull) => open && !draft;
/** Whether the items it does wait for it. For one from a fork they don't: anybody could hold them up. */
const isAwaited = ({ open, fork }: Pull) => open && !fork;

/** What follows from the pull requests of one connection, in one transaction. */
export class Following {
  /** Items whose status was changed, for what answers a change after it is stored (automations). */
  readonly moved: RowChange[] = [];
  private readonly places = new Map<string, Place[]>();

  constructor(
    private readonly app: FastifyInstance,
    private readonly tx: DbLike,
    private readonly connection: Connection,
    /** Whose token it is. */
    private readonly userId: string,
    private readonly only?: ReadonlySet<string>,
  ) {}

  private placesAt(connection: Pick<Connection, "id" | "workspaceId">): Place[] {
    let found = this.places.get(connection.id);
    if (!found) this.places.set(connection.id, (found = placesOf(this.tx, connection, this.only)));
    return found;
  }

  private named(pull: Pull, connection: Pick<Connection, "id" | "workspaceId"> = this.connection): Named[] {
    const places = pull.kind === "pull" ? this.placesAt(connection) : [];
    return places.length ? itemsNamed(this.tx, places, keysOfPull(pull)) : [];
  }

  /**
   * Links it with the items it names, each once: a key that was in it before was dealt with then, so a link that somebody removed stays away.
   * Gives the number of new links.
   */
  link(before: Pull | undefined, pull: Pull): number {
    const had = new Set(before && keysOfPull(before).map(({ key }) => key));
    let made = 0;
    for (const { key, pageId } of this.named(pull)) {
      if (had.has(key) || this.isLinked(pageId, pull.number)) continue;
      if (pull.fork && this.linksOf(pageId) >= ROOM_FOR_FORKS) continue;
      const url = new URL(`https://github.com/${this.connection.name}/pull/${pull.number}`);
      if (this.attempt(() => addKnownLink(this.tx, this.app.linkProviders, this.userId, pageId, url))) made++;
    }
    return made;
  }

  /**
   * Changes the status of the items it does, if something happened to it since `before`. Never twice for one thing, as the state from before is
   * stored in this transaction, and never for what was so before the repository was connected. An item that it isn't linked with is left alone.
   *
   * Anybody can make a pull request from a fork of a public repository and write any key in it. So one from a fork moves nothing when it is
   * opened, and holds nothing up; when it is merged, which takes somebody of the repository, only what it named before counts.
   */
  move(before: Pull | undefined, pull: Pull, intoDefault: boolean | null) {
    const { readUntil, createdAt: since } = this.connection;
    if (!readUntil) return;
    if (before && isAwaited(before)) this.makeWay(before, pull);
    /** One that wasn't known is new, or only found late, such as an old one that somebody writes something in. */
    const isNews = (at: Date | null) => at !== null && (!!before || at >= since) && Date.now() - at.getTime() < TOO_OLD;
    const isMerge = !!pull.mergedAt && !before?.mergedAt && isNews(pull.mergedAt);
    const isOpen = isReady(pull) && !pull.fork && isNews(before ? pull.updatedAt : pull.createdAt);
    if (!isMerge && !isOpen) return;
    if (isMerge && !(intoDefault ?? pull.base === this.connection.defaultBranch)) return;
    const had = new Set(before && keysOfPull(before).flatMap(({ key, moves }) => (moves ? key : [])));
    for (const item of this.named(pull)) {
      const to = isMerge ? item.rule?.merged : item.rule?.opened;
      if (!item.moves || !to || !this.isLinked(item.pageId, pull.number)) continue;
      if (isMerge ? (pull.fork && !had.has(item.key)) || this.isHeld(item.pageId, pull.number) : before && isReady(before) && had.has(item.key)) continue;
      this.attempt(() => this.set(item, to));
    }
  }

  private isLinked = (pageId: string, number: number) =>
    pullsOfPage(this.tx, this.app.linkProviders, this.connection.workspaceId, pageId).has(referenceOf(this.connection.repositoryId, number));

  private linksOf = (pageId: string) => this.tx.select({ id: externalLinks.id }).from(externalLinks).where(eq(externalLinks.pageId, pageId)).all().length;

  /**
   * Of an open one that does items no more: closed, merged or about something else. What was merged after that waited for it only because it was
   * heard of first, as another repository is asked at another time. So that merge counts now. One that was merged while this was open doesn't.
   */
  private makeWay(before: Pull, pull: Pull) {
    const end = (!pull.open && pull.closedAt) || pull.updatedAt;
    const still = new Set(isAwaited(pull) ? this.named(pull).flatMap(({ moves, pageId }) => (moves ? pageId : [])) : []);
    for (const { moves, pageId } of this.named(before)) {
      if (!moves || still.has(pageId) || this.isHeld(pageId, pull.number)) continue;
      const merged = this.others(pageId, pull.number, and(isNotNull(githubItems.mergedAt), eq(githubItems.fork, false)));
      for (const { connection, item, pull: one } of merged) {
        const at = one.mergedAt!;
        const isNews = at >= end && at >= connection.createdAt && Date.now() - at.getTime() < TOO_OLD;
        const to = item.rule?.merged;
        if (isNews && to && one.base === connection.defaultBranch) this.attempt(() => this.set(item, to));
      }
    }
  }

  /** Whether another pull request that does this item is open. Those that only have to do with it don't hold it up, and neither do those from forks. */
  private isHeld = (pageId: string, except: number) => this.others(pageId, except, eq(githubItems.open, true)).some(({ pull }) => isAwaited(pull));

  /** The other pull requests that an item is linked with and that do it, in any repository of the space. */
  private others(pageId: string, except: number, which: SQL | undefined) {
    const { tx, connection } = this;
    const own = referenceOf(connection.repositoryId, except);
    const references = [...pullsOfPage(tx, this.app.linkProviders, connection.workspaceId, pageId)].filter((one) => one !== own);
    return references.flatMap((reference) => {
      const there = tx
        .select({ connection: githubConnections, pull: githubItems })
        .from(githubConnections)
        .innerJoin(githubItems, eq(githubItems.connectionId, githubConnections.id))
        .where(
          and(
            eq(githubConnections.workspaceId, connection.workspaceId),
            eq(githubConnections.repositoryId, repositoryIn(reference)),
            eq(githubItems.number, numberIn(reference)),
            which,
          ),
        )
        .get();
      const item = there && this.named(there.pull, there.connection).find((one) => one.moves && one.pageId === pageId);
      return item ? { ...there, item } : [];
    });
  }

  /** An item goes forward only: to a later category, or to a later status of the same. One that is cancelled stays so. */
  private set({ pageId, place }: Named, to: string) {
    const { tx, userId } = this;
    const { databaseId, properties } = place.items;
    const status = taskColumns(place.items)?.status;
    const { page } = requireRow(tx, userId, databaseId, pageId, "editor");
    assertUnlocked(page);
    const before = rowSnapshot(tx, databaseId, pageId);
    if (!status || !before) return;
    const values = tx.select({ props: pages.props }).from(pages).where(eq(pages.id, pageId)).get()!.props ?? {};
    const options = offeredOptions(status, { properties, values: values as Record<string, never> });
    const target = options.find(({ id }) => id === to);
    // Its present one can be one that isn't offered for it any more.
    const all = offeredOptions(status, null);
    const now = all.find(({ id }) => id === values[status.id]);
    if (!target || statusGroupOf(target) === "cancelled") return;
    if (now && placeIn(all, now.id) >= placeIn(all, target.id)) return;
    const edit = prepareRowEdit(tx, userId, databaseId, pageId, { values: { [status.id]: target.id } }, true);
    const change = newOperation("github", userId, { executor: { type: "github", id: this.connection.id } });
    recordChanges(tx, change, () => writeRowEdit(tx, userId, databaseId, pageId, edit));
    const after = rowSnapshot(tx, databaseId, pageId);
    if (after) this.moved.push({ databaseId, rowId: pageId, before, after, operationId: change.operationId });
  }

  /**
   * One thing by itself: what can't be done for one item holds up neither the others nor the reading. Refused is what the person may not do
   * there any more, and what is locked: nobody is told, as they may not be able to read the item either.
   */
  private attempt(run: () => unknown): boolean {
    const moved = this.moved.length;
    try {
      this.tx.transaction(run);
      return true;
    } catch (err) {
      this.moved.length = moved;
      if (!(err instanceof HttpError)) this.app.log.error({ err, connection: this.connection.id }, "An item could not follow a pull request");
      return false;
    }
  }
}

/** The options are in order, each category after the one before it, and "cancelled" the last. */
const placeIn = (options: readonly { id: string }[], id: string) => options.findIndex((option) => option.id === id);

// --- Which projects, for the settings of a connection ------------------------------------------------

/** The projects of the space's trackers that somebody can read, and what the items of each can be set to. */
export function projectChoices(db: DbLike, userId: string, workspaceId: string): GitHubProjectChoice[] {
  return trackersWithProjects(db, workspaceId).flatMap(({ items, projects, projectColumn }) => {
    const access = databaseAccess(db, userId, projects.databaseId);
    if (!access) return [];
    const keyId = keyColumn(projects.properties);
    const status = databaseAccess(db, userId, items.databaseId)?.kind === "whole" ? taskColumns(items)?.status : undefined;
    return db
      .select({ id: pages.id, title: pages.title, props: pages.props })
      .from(pages)
      .where(liveRowOf(projects.databaseId))
      .orderBy(asc(pages.title), asc(pages.id))
      .all()
      .filter(({ id }) => access.kind === "whole" || access.rows.has(id))
      .map(({ id, title, props }) => ({
        id,
        title,
        key: (keyId && projectKey(props?.[keyId])) || null,
        statuses: (status ? offeredOptions(status, { properties: items.properties, values: { [projectColumn.id]: [id] } }) : []).flatMap((option) =>
          statusGroupOf(option) === "cancelled" ? [] : { id: option.id, name: option.name, color: option.color, group: statusGroupOf(option) },
        ),
      }));
  });
}

/** Those of each connection, of `choices`: what its owner can read. */
export function projectsOf(db: DbLike, workspaceId: string, choices: readonly GitHubProjectChoice[]): Map<string, GitHubProject[]> {
  const known = new Map(choices.map((choice) => [choice.id, choice]));
  const found = new Map<string, GitHubProject[]>();
  const lines = db
    .select({ rule: githubProjects })
    .from(githubProjects)
    .innerJoin(githubConnections, eq(githubConnections.id, githubProjects.connectionId))
    .where(eq(githubConnections.workspaceId, workspaceId))
    .orderBy(asc(githubProjects.createdAt))
    .all();
  for (const { rule } of lines) {
    const { connectionId, projectId, opened, merged } = rule;
    const project = known.get(projectId);
    if (!project) continue;
    const { id, title, key } = project;
    found.set(connectionId, [...(found.get(connectionId) ?? []), { id, title, key, opened, merged }]);
  }
  return found;
}

// --- For people, on an item ---------------------------------------------------------------------------

const isPullState = (state: string | null): state is PullOfItem["state"] => (PULL_STATES as readonly (string | null)[]).includes(state);

/** The pull requests linked with the items of a database, as their links say. For who can read all of it; others have the links of each page. */
export function pullsIn(db: DbLike, userId: string, databaseId: string): PullsOfItems {
  if (databaseAccess(db, userId, databaseId)?.kind !== "whole") throw notFound();
  const pulls: PullsOfItems["pulls"] = {};
  const lines = db
    .select({ pageId: externalLinks.pageId, reference: externalLinks.reference, state: externalLinks.state })
    .from(pages)
    .innerJoin(externalLinks, eq(externalLinks.pageId, pages.id))
    .where(and(liveRowOf(databaseId), eq(externalLinks.provider, GITHUB), eq(externalLinks.kind, "pull"), isNotNull(externalLinks.state)))
    .orderBy(externalLinks.createdAt, sql`${externalLinks}.rowid`)
    .all();
  for (const { pageId, reference, state } of lines) {
    if (isPullState(state)) (pulls[pageId] ??= []).push({ number: numberIn(reference!), state });
  }
  return { pulls };
}

/**
 * The last pull requests of the space's repositories, for a link by hand from a page. For members only: a guest's link says nothing of them either.
 * Where titles are hidden there is none, nor a word of the branch or the description. Nothing says which items one of them names: that
 * would tell of items the person can't read.
 */
export function lastPulls(db: DbLike, providers: LinkProviders, userId: string, pageId: string): PullChoice[] {
  const { page } = requirePageRole(db, userId, pageId, "editor");
  if (!getWorkspaceRole(db, userId, page.workspaceId)) throw notFound();
  const linked = pullsOfPage(db, providers, page.workspaceId, pageId);
  const connections = db.select().from(githubConnections).where(eq(githubConnections.workspaceId, page.workspaceId)).all();
  return connections
    .flatMap(({ id, repositoryId, name, titles }) =>
      db
        .select()
        .from(githubItems)
        .where(and(eq(githubItems.connectionId, id), eq(githubItems.kind, "pull")))
        // The newest, by the key of the table: the time of a change would have it read every description.
        .orderBy(desc(githubItems.number))
        .limit(LAST_ONES + linked.size)
        .all()
        .flatMap((pull) => {
          const state = stateOf(pull);
          if (linked.has(referenceOf(repositoryId, pull.number)) || !isPullState(state)) return [];
          const url = `https://github.com/${name}/pull/${pull.number}`;
          const choice: PullChoice = { repository: name, number: pull.number, url, title: (titles && pull.title) || null, state };
          return { at: pull.createdAt?.getTime() ?? 0, choice };
        }),
    )
    .sort((a, b) => b.at - a.at)
    .slice(0, LAST_ONES)
    .map(({ choice }) => choice);
}
