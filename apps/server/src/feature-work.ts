import { AsyncResource } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { ColumnMeaning } from "@nibloft/shared/property-meanings";
import type { RowChangeKind } from "@nibloft/shared/row-events";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db, DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { LONGEST_WAIT, type Delivery } from "./event-delivery.js";
import { announceEvent, type About, type EventHandler, type RowOffer, type Wish } from "./event-handlers.js";
import { kept } from "./permissions.js";
import { databaseRoles } from "./property-meanings.js";
import type { FeatureSpace, SpaceFeature, SpaceFeatures } from "./space-features.js";

/**
 * What a feature for spaces does by itself: answers to changes, rounds of timers, and jobs. How to write one is in
 * docs/PLUGINS.md, "What a feature does by itself".
 *
 * All three are lines of `event_deliveries` (event-delivery.ts), so all have the same: a limited time for each attempt, ten attempts,
 * the list for administrators, and nothing lost in a restart. Each goes through `behindQuestion`, which asks whether the feature is on
 * there. No code of a feature runs while a change is written: what it wants is said beforehand, as data.
 */

/** The ids of the columns that the handler named, by their meaning when the change was made, or the content of an announced event. */
export interface Told {
  columns: Partial<Record<ColumnMeaning, string>>;
  content: unknown;
}

/** Which changes a handler is told of. */
export interface Wanted {
  /**
   * Of the items of databases with a column of one of these meanings: a change of such a column, and all that happens to the
   * item as a whole (new, moved here, to the trash and back).
   */
  rows?: {
    columns: readonly ColumnMeaning[];
    /** Only these. */
    kinds?: readonly RowChangeKind[];
    /** Columns whose value is kept with the event, as it was after the change. */
    keep?: readonly ColumnMeaning[];
  };
  /** What others announce, by name, such as `comment.created`. */
  events?: readonly string[];
}

type Common = Pick<EventHandler, "name" | "label" | "reach" | "seconds" | "parallel">;

/** Like an `EventHandler`, without a question of its own. */
export interface FeatureHandler extends Common {
  wants: Wanted;
  deliver: (delivery: Delivery<Told>, space: FeatureSpace) => Promise<void> | void;
}

/** Work that has to be finished, started with `SpaceFeatures.startJob`. */
export interface FeatureJob<Input = unknown> extends Common {
  /** `delivery.decision` is what it was started with. Called again after a failure or a stop. */
  run: (delivery: Delivery<Input>, space: FeatureSpace) => Promise<void> | void;
}

/** Something to do regularly in each space where the feature is on. */
export interface FeatureTimer extends Pick<Common, "name" | "label" | "seconds"> {
  /** Milliseconds from the start of a round to the next, a minute at least. */
  every: number;
  /** One round in one space. What it sends outside Nibloft is for a job with `reach: "outside"`. */
  run: (delivery: Delivery<null>, space: FeatureSpace) => Promise<void> | void;
}

const MINUTE = 60_000;
/** How often the timers are looked at. */
const LOOK_EVERY = 10_000;
/** Spaces in one transaction. */
const TOGETHER = 50;

// Most databases have no column with a meaning: that is known without reading all of their columns.
const hasMeaning = `SELECT 1 FROM database_properties WHERE database_id = ? AND instr(config, '"meaning"') LIMIT 1`;

function questions(features: SpaceFeatures, feature: string, { rows, events }: Wanted): Pick<EventHandler<Told>, "rows" | "others"> {
  return {
    rows:
      rows &&
      ((tx) => {
        // Once for each operation and database: an import has thousands of rows.
        const known = new Map<string, { space: string; columns: Told["columns"]; keep: string[] } | null>();
        const look = (databaseId: string) => {
          if (!kept<[string], unknown>(tx, hasMeaning).get(databaseId)) return null;
          const space = features.spaceWhereOn(tx, feature, { pageId: databaseId, workspaceId: null });
          if (!space) return null;
          const roles = databaseRoles(tx, databaseId).columns;
          const ids = (meanings: readonly ColumnMeaning[]) => meanings.flatMap((meaning) => (roles[meaning] ? [[meaning, roles[meaning].id] as const] : []));
          const columns = ids(rows.columns);
          const keep = ids(rows.keep ?? []);
          return columns.length ? { space, columns: Object.fromEntries([...columns, ...keep]), keep: keep.map(([, id]) => id) } : null;
        };
        return ({ kind, databaseId, cells }: RowOffer): Wish<Told> | null => {
          if (rows.kinds && !rows.kinds.includes(kind)) return null;
          let found = known.get(databaseId);
          if (found === undefined) known.set(databaseId, (found = look(databaseId)));
          if (!found) return null;
          const { space, columns, keep } = found;
          if (kind === "row.changed" && !rows.columns.some((meaning) => columns[meaning] && cells?.[columns[meaning]])) return null;
          return { decision: { columns, content: null }, snapshot: keep, space };
        };
      }),
    others: events && announced(features, feature, events, (content): Told => ({ columns: {}, content })),
  };
}

/** Wants what is announced under these names about something in a space where the feature is on. */
const announced =
  <Decision>(features: SpaceFeatures, feature: string, names: readonly string[], decide: (content: unknown) => Decision): EventHandler<Decision>["others"] =>
  (tx) =>
  ({ kind, content, ...about }) => {
    const space = names.includes(kind) && features.spaceWhereOn(tx, feature, about);
    return space ? { decision: decide(content), space } : null;
  };

const jobKind = (name: string) => `job.${name}`;
const timerKind = (name: string) => `timer.${name}`;

/** What a feature does by itself, each as a handler of events behind the question whether it is on. */
export function handlersOf(features: SpaceFeatures, { id, handlers, jobs, timers }: SpaceFeature, app: FastifyInstance) {
  const behindQuestion = <Decision>(
    { name, label, reach, seconds, parallel }: Common,
    question: Pick<EventHandler<Decision>, "rows" | "others" | "brief">,
    run: (delivery: Delivery<Decision>, space: FeatureSpace) => Promise<void> | void,
  ): EventHandler => {
    const handler: EventHandler<Decision> = {
      ...{ name, label, reach, seconds, parallel, ...question },
      mayRun: (db, about) => features.spaceWhereOn(db, id, about) !== null,
      // The place is asked for again: an item can be in another space by now.
      deliver: (delivery) => {
        const space = features.spaceWhereOn(app.db, id, delivery.event);
        if (space) return run(delivery, features.space(id, space));
      },
    };
    return handler as EventHandler;
  };
  const ownTimers = timers?.(app) ?? [];
  return {
    timers: ownTimers,
    handlers: [
      ...(handlers?.(app) ?? []).map((handler) => behindQuestion(handler, questions(features, id, handler.wants), handler.deliver)),
      ...(jobs?.(app) ?? []).map((job) => behindQuestion(job, { others: announced(features, id, [jobKind(job.name)], (input) => input) }, job.run)),
      ...ownTimers.map((timer) =>
        behindQuestion({ ...timer, reach: "inside" }, { others: announced(features, id, [timerKind(timer.name)], () => null), brief: true }, timer.run),
      ),
    ],
  };
}

/** Whoever is asked about a job, or a page, or a space as a whole. */
export type JobAbout = { pageId: string } | { workspaceId: string };

/** In the transaction that decides on it. Each job is by itself unless they share an `order`. */
export const announceJob = (tx: DbLike, name: string, input: unknown, about: JobAbout, { order, actorId }: { order?: string; actorId?: string | null }) =>
  announceEvent(tx, { kind: jobKind(name), content: input, ...about, actorId, order: order ?? `job ${randomUUID()}` });

/** The page's space. Null: there is no such page any more, or what it is about has no space. */
export const spaceOfAbout = (db: DbLike, { pageId, workspaceId }: About): string | null =>
  pageId === null ? workspaceId : (db.select({ id: pages.workspaceId }).from(pages).where(eq(pages.id, pageId)).get()?.id ?? null);

type Log = { error: (obj: unknown, msg?: string) => void };

/**
 * Starts the rounds of the timers. When each is due is in the table `feature_timers`, so one that came due while the server was off has
 * one round at the next start. A round that isn't over, or that waits for another attempt, keeps the next from starting.
 */
export function createFeatureTimers(db: Db, features: SpaceFeatures, log: Log) {
  /** `lasts`: how long an attempt may take. */
  const timers: { feature: string; name: string; every: number; lasts: number }[] = [];
  let interval: NodeJS.Timeout | undefined;
  let working: Promise<void> | undefined;
  let stopped = false;

  const dueQuery = `
    SELECT f.workspace_id FROM space_features f LEFT JOIN feature_timers t ON t.workspace_id = f.workspace_id AND t.timer = @name
    WHERE f.feature = @feature AND f.enabled AND (t.next_at IS NULL OR t.next_at <= @now OR t.next_at > @now + @every)
      AND NOT EXISTS (SELECT 1 FROM event_deliveries d WHERE d.handler = @name AND d.stream = f.workspace_id AND d.state = 'waiting')`;
  // A round that failed while the clock was ahead would keep the others from starting until that time comes. It is due again once an
  // attempt that may still be at work is over.
  const strayQuery = "SELECT id FROM event_deliveries WHERE handler = @name AND state = 'waiting' AND next_at > @now + @longest";
  const backQuery = `UPDATE event_deliveries SET next_at = @now + @lasts WHERE id IN (${strayQuery})`;
  // Further away than a round: the clock was ahead. Checked again, as another server on the same folder may have been faster.
  const takeQuery = `
    INSERT INTO feature_timers (workspace_id, timer, next_at) VALUES (@space, @name, @now + @every)
    ON CONFLICT DO UPDATE SET next_at = excluded.next_at WHERE next_at <= @now OR next_at > @now + @every`;

  async function round(now: number) {
    for (const { feature, name, every, lasts } of timers) {
      const ahead = { name, now, longest: LONGEST_WAIT };
      if (kept<[object], number>(db, strayQuery).get(ahead)) kept<[object], never>(db, backQuery).run({ ...ahead, lasts });
      const due = kept<[object], string>(db, dueQuery).pluck().all({ feature, name, every, now }) as string[];
      for (let from = 0; from < due.length && !stopped; from += TOGETHER) {
        db.transaction(
          (tx) => {
            for (const space of due.slice(from, from + TOGETHER)) {
              // Forbidden by a policy: it stays due until that changes.
              if (!features.isOn(tx, feature, space)) continue;
              if (!kept<[object], never>(tx, takeQuery).run({ space, name, every, now }).changes) continue;
              announceEvent(tx, { kind: timerKind(name), content: null, workspaceId: space, order: space });
            }
          },
          { behavior: "immediate" },
        );
        await nextTurn();
      }
    }
  }
  /** `now`: for tests. */
  const tick = (now = Date.now()) => (working ??= round(now).finally(() => (working = undefined)));
  // Bound to the start of the server, as the worker is (event-delivery.ts).
  const look = AsyncResource.bind(() => void tick().catch((err) => log.error({ err }, "Couldn't start the timers of features")));
  return {
    tick,
    add: (feature: string, { name, every, seconds = 60 }: FeatureTimer) =>
      void timers.push({ feature, name, every: Math.max(MINUTE, every), lasts: seconds * 1000 }),
    /** Without a timer there is nothing to look at. */
    start() {
      if (!timers.length) return;
      look();
      interval = setInterval(look, LOOK_EVERY).unref();
    },
    async stop() {
      stopped = true;
      clearInterval(interval);
      await working?.catch(() => undefined);
    },
  };
}
