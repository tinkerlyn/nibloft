import { ConnectionError } from "../../connection/errors";
import {
  applyView,
  relatedGroupsOf,
  type DatabaseProperty,
  type DatabaseViewInfo,
  type FoundRow,
  type GroupAxis,
  type MobileDatabaseGroups,
  type RelatedGroupRows,
  type RelatedGroups,
  type ViewContext,
} from "../../reuse/database";
import type { Replica } from "../../storage";
import type { ReadTransaction, Task } from "../../storage/transaction";
import { storedViews } from "../view-config/projection";
import { boardGroupProperty, boardSubGroupProperty } from "./board";
import { hasGroupsTable, readRelatedGroups, relatedGroupsTable, type KeptGroups } from "./relatedGroupsStore";
import { frameBodies, readableProjection } from "./replica";
import { readSectionViews } from "./sectionViewsStore";
import { liveTiming } from "./live";
import { selectionKey } from "./selection";
import type { DatabaseSelection, DatabaseTransport } from "./types";

/** As many as the server gives at once: `GROUPS_PAGE` in apps/server/src/relation-groups.ts. */
export const groupsPage = 100;
/**
 * A new sprint changes nothing in the copy of the tasks: an answer is asked for again after this long, never by a timer. The
 * board on screen is asked about along with its copy (`follow`).
 */
export const GROUPS_RECHECK = 60_000;
/** Boards asked about after one refresh of a copy. The one on screen always is. */
const perRefresh = 8;

/** "All" and "only with cards" get the same rows from the server; a filter gets its own. */
export function groupsBasis(chosen: RelatedGroups): string {
  if (typeof chosen === "string") return "all";
  const filters = chosen.filters.map((filter) => Object.fromEntries(Object.entries(filter).sort(([a], [b]) => (a < b ? -1 : 1))));
  return JSON.stringify([filters.length > 1 ? (chosen.filterMode ?? "and") : "and", filters]);
}

/** What a board says of the related rows it is grouped by. Absent when it isn't grouped by a relation. */
export type GroupsState = {
  chosen: RelatedGroups;
  /** Whether cards can be dropped in them. */
  writable: boolean;
  /** Whether there are more to show. */
  more: boolean;
  /** Never answered: the board shows the ones its cards name, and the empty ones take a connection. */
  unanswered?: boolean;
};
export type AxisGroups = { related?: RelatedGroupRows; state: GroupsState };

/** The relation that splits a board's cards along an axis. */
export function boardRelation(view: DatabaseViewInfo | null, properties: readonly DatabaseProperty[], axis: GroupAxis): DatabaseProperty | undefined {
  if (view?.type !== "board") return;
  const prop = axis === "groupBy" ? boardGroupProperty(properties, view.config) : boardSubGroupProperty(properties, view.config);
  return prop?.type === "relation" ? prop : undefined;
}

/** The answer for a view: its own, or the one another board got for the same relation, when no filter picks the rows. */
function answerFor(kept: readonly KeptGroups[], viewId: string, prop: DatabaseProperty, basis: string): KeptGroups | undefined {
  const fits = kept.filter((entry) => entry.property === prop.id && entry.related === prop.config.databaseId && entry.basis === basis);
  return fits.find((entry) => entry.viewId === viewId) ?? (basis === "all" ? fits[0] : undefined);
}

/**
 * The related rows that are groups of a board, for the shared `groupRows`: adapted from `useRelatedGroups` in
 * apps/web/src/database/relatedGroups.ts. A relation of a database to itself has them here already, `count` at a time.
 */
export function axisGroups(
  view: DatabaseViewInfo | null,
  databaseId: string,
  ctx: ViewContext,
  axis: GroupAxis,
  kept: readonly KeptGroups[],
  count = groupsPage,
): AxisGroups | undefined {
  const prop = view && boardRelation(view, ctx.properties, axis);
  if (!prop) return;
  const chosen = relatedGroupsOf(view, axis);
  const shape = { empty: chosen !== "used", only: typeof chosen === "object" };
  if (prop.config.databaseId === databaseId) {
    const rows = typeof chosen === "object" ? applyView(ctx, chosen) : ctx.rows;
    return {
      related: {
        ...shape,
        rows: chosen === "used" ? rows : rows.slice(0, count),
        later: chosen === "all" ? rows.slice(count).map(({ id }) => id) : undefined,
      },
      state: { chosen, writable: true, more: chosen !== "used" && rows.length > count },
    };
  }
  const answer = answerFor(kept, view.id, prop, groupsBasis(chosen));
  // Without an answer the server says no when a card is dropped, if it has to.
  if (!answer) return { state: { chosen, writable: true, more: false, unanswered: true } };
  return {
    related: { ...shape, rows: answer.rows, later: answer.later },
    state: { chosen, writable: answer.writable, more: chosen !== "used" && answer.next !== null },
  };
}

/** `place`: it was made for a section, and is given out there alone. */
type Need = { viewId: string; prop: DatabaseProperty; basis: string; empty: boolean; place?: { page: string; section: string } };

/** The boards of a copy that are grouped by the rows of another database, with what the server has as their settings. */
function* groupsNeeded(tx: ReadTransaction, key: string, databaseId: string): Task<{ needs: Need[]; watermark: string; fence: number } | undefined> {
  const projection = yield* readableProjection(tx, key);
  if (!projection?.environment) return;
  const [schema] = yield* frameBodies(tx, key, ["schema"]);
  if (schema?.type !== "schema") return;
  const views = (yield* storedViews(tx, key)).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1));
  const made = (yield* readSectionViews(tx, key)).flatMap(({ view, page, section }) => (view ? [{ view, place: { page, section } }] : []));
  const needs = [...views.map((view) => ({ view, place: undefined })), ...made].flatMap(({ view, place }) =>
    (["groupBy", "subGroupBy"] as const).flatMap((axis) => {
      const prop = boardRelation(view, schema.properties, axis);
      if (!prop?.config.databaseId || prop.config.databaseId === databaseId) return [];
      const chosen = relatedGroupsOf(view, axis);
      return [{ viewId: view.id, prop, basis: groupsBasis(chosen), empty: chosen !== "used", place }];
    }),
  );
  return { needs, watermark: JSON.stringify(projection.environment.watermark), fence: projection.fence };
}

/** Asks for the groups of boards and keeps the answers: after each refresh of a copy, when a board opens, and for more of them. */
export class RelatedGroupAnswers {
  private readonly running = new Map<string, Promise<void>>();
  /** The boards on screen, by their copy, and until when `follow` leaves them alone. */
  private readonly shown = new Map<string, { views: string[]; rest: number }>();

  constructor(
    private readonly replica: Replica,
    private readonly transport: DatabaseTransport,
    private readonly canRead: () => boolean,
    private readonly now: () => number,
  ) {}

  supported() {
    return !!this.transport.groups && this.transport.supportsGroups?.() === true;
  }

  /** `viewId`: the board on screen, asked about first and alone. */
  refresh(selection: DatabaseSelection, viewId?: string, signal?: AbortSignal): Promise<void> {
    return this.once(selection, viewId, async () => void (await this.update(selection, viewId, false, signal)));
  }

  /** A board is on screen: its columns follow at the pace of its cards, until the returned function is called. */
  show(selection: DatabaseSelection, viewId: string): () => void {
    const key = selectionKey(selection);
    const shown = this.shown.get(key) ?? { views: [], rest: 0 };
    this.shown.set(key, shown);
    shown.views.push(viewId);
    return () => {
      shown.views.splice(shown.views.indexOf(viewId), 1);
      if (!shown.views.length && this.shown.get(key) === shown) this.shown.delete(key);
    };
  }

  /**
   * After each answer about a copy on screen, as a part of the same turn (`LiveCopies`): asks for the columns of its boards on
   * screen that weren't read since `since`. It asks whether or not something changed, so it tells nobody that something did.
   */
  async follow(selection: DatabaseSelection, since: number, signal: AbortSignal): Promise<void> {
    const shown = this.shown.get(selectionKey(selection));
    if (!shown || this.now() < shown.rest) return;
    try {
      let requests = 0;
      await this.once(selection, undefined, async () => {
        requests = await this.update(selection, undefined, false, signal, { views: shown.views, since });
      });
      // Many columns take many requests: 60 a minute at most, half of what the server allows.
      shown.rest = this.now() + requests * liveTiming.spacing;
    } catch (error) {
      if (signal.aborted) return;
      const asked = (error instanceof ConnectionError && error.details.retryAfterMs) || 0;
      shown.rest = this.now() + Math.max(asked, GROUPS_RECHECK);
    }
  }

  /** The next rows of a board, for "Show more columns". */
  more(selection: DatabaseSelection, viewId: string, property: string): Promise<void> {
    return this.once(selection, viewId, async () => void (await this.update(selection, viewId, property)));
  }

  /** One at a time for a selection: the answers of two would mix. */
  private once(selection: DatabaseSelection, viewId: string | undefined, work: () => Promise<void>): Promise<void> {
    const key = selectionKey(selection);
    const next = (this.running.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
    this.running.set(key, next);
    return next.finally(() => {
      if (this.running.get(key) === next) this.running.delete(key);
    });
  }

  /** How many requests it took. `live`: only what these boards on screen have an answer for, from before `since`. */
  private async update(
    selection: DatabaseSelection,
    viewId: string | undefined,
    more: string | false,
    signal?: AbortSignal,
    live?: { views: readonly string[]; since: number },
  ): Promise<number> {
    if (selection.rowId || !this.supported() || !this.canRead() || this.replica.restoredFromBackup) return 0;
    const key = selectionKey(selection);
    const plan = await this.replica.readSnapshot(function* (tx) {
      const needed = yield* groupsNeeded(tx, key, selection.databaseId);
      return needed && { ...needed, kept: yield* readRelatedGroups(tx, key) };
    });
    if (!plan) return 0;
    const { needs, kept, watermark, fence } = plan;
    const at = this.now();
    const keptFor = ({ viewId, prop }: Need) => kept.find((entry) => entry.viewId === viewId && entry.property === prop.id);
    const stale = kept.filter((entry) => !needs.some((need) => need.viewId === entry.viewId && need.prop.id === entry.property));
    if (stale.length && !viewId && !live) {
      await this.replica.write(function* (tx) {
        for (const entry of stale) {
          yield* tx.run({ table: relatedGroupsTable, key }, "DELETE FROM database_related_groups WHERE selection = ? AND view_id = ? AND property = ?", [
            key,
            entry.viewId,
            entry.property,
          ]);
        }
      });
    }
    const due = needs
      .filter((need) => {
        if (viewId && need.viewId !== viewId) return false;
        if (more !== false) return need.prop.id === more;
        const entry = keptFor(need);
        if (live) return !!entry && need.empty && live.views.includes(need.viewId) && entry.readAt < live.since;
        const old = !entry || at - entry.readAt >= GROUPS_RECHECK || at < entry.readAt;
        return old || entry.basis !== need.basis || entry.related !== need.prop.config.databaseId || entry.watermark !== watermark;
      })
      .sort((a, b) => (keptFor(a)?.readAt ?? 0) - (keptFor(b)?.readAt ?? 0))
      .slice(0, viewId ? undefined : perRefresh);
    let requests = 0;
    for (const need of due) {
      const entry = keptFor(need);
      const same = entry?.basis === need.basis && entry.related === need.prop.config.databaseId;
      if (more !== false && (!same || entry.next === null)) continue;
      const pages = Math.max(1, same ? Math.ceil(entry.rows.length / groupsPage) : 1) + (more === false ? 0 : 1);
      const answer = await this.ask(selection, need, pages, signal);
      requests += pages;
      const { canRead, now } = this;
      await this.replica.write(function* (tx) {
        // The copy may have been cleared or refused while the request ran: keep nothing for it then.
        const current = yield* readableProjection(tx, key);
        if (signal?.aborted || !canRead() || !current || current.fence !== fence || !(yield* hasGroupsTable(tx))) return;
        if (!answer) {
          yield* tx.run({ table: relatedGroupsTable, key }, "DELETE FROM database_related_groups WHERE selection = ? AND view_id = ? AND property = ?", [
            key,
            need.viewId,
            need.prop.id,
          ]);
          return;
        }
        const lists = [JSON.stringify(answer.rows), JSON.stringify(answer.later)] as const;
        const unchanged =
          same &&
          lists[0] === JSON.stringify(entry.rows) &&
          lists[1] === JSON.stringify(entry.later) &&
          entry.next === answer.next &&
          entry.writable === answer.writable;
        // Like the copy: an answer without changes writes nothing, but once a minute.
        if (live && unchanged && entry.watermark === watermark && at - entry.readAt < GROUPS_RECHECK) return;
        yield* tx.run(
          // Open boards ignore this key: they have these groups.
          { table: relatedGroupsTable, key: unchanged ? JSON.stringify(["checked", key]) : key },
          `INSERT INTO database_related_groups(selection, view_id, property, related, basis, row_list, later, next_cursor, writable, watermark, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(selection, view_id, property) DO UPDATE SET related = excluded.related, basis = excluded.basis, row_list = excluded.row_list,
             later = excluded.later, next_cursor = excluded.next_cursor, writable = excluded.writable, watermark = excluded.watermark, read_at = excluded.read_at`,
          [key, need.viewId, need.prop.id, need.prop.config.databaseId!, need.basis, ...lists, answer.next, answer.writable ? 1 : 0, watermark, now()],
        );
      });
    }
    return requests;
  }

  /** As many pages as are shown. None when this board has no answer for this account: it reads only part of the database. */
  private async ask(selection: DatabaseSelection, { viewId, prop, place }: Need, pages: number, signal?: AbortSignal) {
    const session = await this.transport.session(signal);
    const rows = new Map<string, FoundRow>();
    let first: MobileDatabaseGroups | undefined;
    let next: string | null = null;
    for (let page = 0; page < pages; page++) {
      let answer: MobileDatabaseGroups;
      try {
        answer = await this.transport.groups!({ databaseId: selection.databaseId, property: prop.id, viewId, ...place, ...(next && { cursor: next }) }, session, signal);
      } catch (error) {
        const { status } = error instanceof ConnectionError ? error.details : {};
        if (status === 400 || status === 403 || status === 404) return;
        throw error;
      }
      first ??= answer;
      // Rows moved between two pages while they were asked for can come twice.
      for (const row of answer.rows) rows.set(row.id, row);
      next = answer.nextCursor;
      if (next === null) break;
    }
    return { rows: [...rows.values()], later: first!.later ?? [], next, writable: first!.writable };
  }
}
