import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { atLeast, automationTriggerSchema, buttonStepSchema, DAY_REMINDER_HOUR, nextScheduledRun, t, type Automation, type ButtonStep } from "@nibloft/shared";
import { z } from "zod";
import type { Db, DbLike } from "./db/index.js";
import { automationRuns, automations, pages, rowCreationEvents, rowOperationRows, rowOperations, users } from "./db/schema.js";
import { listProperties, getRowPage, listRowPages, toRow } from "./databases.js";
import { getPageRole } from "./permissions.js";
import { actingAs, cellText, runButton, type ButtonContext } from "./buttons.js";
import { INTERNAL_HEADER, INTERNAL_SECRET } from "./internal.js";
import { withoutTokenScope } from "./api-tokens.js";
import { reactionTo, withChangeOrigin } from "./change-context.js";
import { canonicalPayloadHash } from "./page-creation.js";
import { requireRow } from "./row-creation.js";
import { HttpError } from "./http.js";

/** Marks the API calls automations make: what they change doesn't set off automations again. */
export const AUTOMATION_HEADER = "x-nibloft-automation";

/** Whether a request comes from an automation's steps. */
export function fromAutomation(req: FastifyRequest): boolean {
  return req.headers[AUTOMATION_HEADER] === "1" && req.headers[INTERNAL_HEADER] === INTERNAL_SECRET;
}

const KEPT_RUNS = 20;
/** A date that arrived longer ago than this (the server was off) doesn't set anything off any more. */
const TOO_LATE = 24 * 3600_000;

export type AutomationRow = typeof automations.$inferSelect;

const pad = (n: number) => String(n).padStart(2, "0");
/** Now, in the server's time zone: "2026-11-02T08:30". */
export const localNow = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

export function readAutomation(db: DbLike, id: string) {
  return db.select().from(automations).where(eq(automations.id, id)).get();
}

export function setAutomationEnabled(db: DbLike, current: AutomationRow, userId: string, enabled: boolean) {
  if (enabled === current.enabled) return current;
  return db
    .update(automations)
    .set({ enabled, createdBy: enabled ? userId : current.createdBy })
    .where(eq(automations.id, current.id))
    .returning()
    .get()!;
}

export function automationButton(a: AutomationRow, rowId: string | null): ButtonContext {
  return {
    config: {
      label: a.name,
      color: "default",
      steps: z
        .array(buttonStepSchema)
        .parse(a.steps)
        .filter((s: ButtonStep) => s.type !== "open"),
      form: null,
    },
    pageId: rowId ?? a.databaseId,
    row: rowId ? { databaseId: a.databaseId, id: rowId } : null,
  };
}

export function manualAutomationButton(db: DbLike, userId: string, a: AutomationRow, rowId: string | null) {
  if (rowId) {
    if (automationTriggerSchema.parse(a.trigger).type === "schedule") throw new HttpError(400, "validation", t("automation.scheduleNoRow"));
    requireRow(db, userId, a.databaseId, rowId, "editor");
  }
  return automationButton(a, rowId);
}

export function automationRunAccount(db: DbLike, a: AutomationRow) {
  const author = db.select().from(users).where(eq(users.id, a.createdBy)).get();
  if (!author || author.disabled) return { error: t("automation.pausedAccount") };
  if (!withoutTokenScope(() => atLeast(getPageRole(db, author.id, a.databaseId), "editor"))) {
    return { error: t("automation.pausedPermission", { name: author.name }) };
  }
  return { author };
}

export function pruneAutomationRuns(db: DbLike, automationId: string) {
  // Keep the latest runs, date milestones and runs for pending row events.
  const pending = (rowId: string) => !!db.select({ id: rowCreationEvents.rowId }).from(rowCreationEvents).where(eq(rowCreationEvents.rowId, rowId)).get();
  const old = db
    .select({ id: automationRuns.id, key: automationRuns.key })
    .from(automationRuns)
    .where(eq(automationRuns.automationId, automationId))
    .orderBy(desc(automationRuns.createdAt))
    .all()
    .slice(KEPT_RUNS)
    .filter(
      ({ key }) =>
        !key || key.startsWith("mobile-command:") || key.startsWith("schedule:") || (key.startsWith("row-added:") && !pending(key.slice("row-added:".length))),
    );
  if (old.length)
    db.delete(automationRuns)
      .where(
        inArray(
          automationRuns.id,
          old.map(({ id }) => id),
        ),
      )
      .run();
}

/** When a date sets off "date reached": at its time, or at 9:00 for a day without one. */
function dateMoment(date: string): Date {
  const [y, m, d] = date.slice(0, 10).split("-").map(Number) as [number, number, number];
  const [hh, mm] = date.includes("T") ? (date.slice(11, 16).split(":").map(Number) as [number, number]) : [DAY_REMINDER_HOUR, 0];
  return new Date(y, m - 1, d, hh, mm);
}

export function toAutomation(db: Db, a: AutomationRow): Automation {
  const runs = db.select().from(automationRuns).where(eq(automationRuns.automationId, a.id)).orderBy(desc(automationRuns.createdAt)).limit(5).all();
  const ids = runs.map((r) => r.rowId).filter((id): id is string => !!id);
  const titles = new Map(
    ids.length
      ? db
          .select({ id: pages.id, title: pages.title })
          .from(pages)
          .where(inArray(pages.id, ids))
          .all()
          .map((p) => [p.id, p.title])
      : [],
  );
  const author = db.select({ name: users.name }).from(users).where(eq(users.id, a.createdBy)).get();
  return {
    id: a.id,
    databaseId: a.databaseId,
    name: a.name,
    enabled: a.enabled,
    trigger: automationTriggerSchema.parse(a.trigger),
    steps: z.array(buttonStepSchema).parse(a.steps),
    createdByName: author?.name ?? "?",
    runs: runs.map((r) => ({ at: r.createdAt.toISOString(), rowId: r.rowId, rowTitle: (r.rowId && titles.get(r.rowId)) || "", error: r.error })),
  };
}

/** A row's values by column id (title included), to compare before and after a change. */
export function rowSnapshot(db: DbLike, databaseId: string, rowId: string): Record<string, unknown> | null {
  const page = getRowPage(db, databaseId, rowId);
  return page ? toRow(page, listProperties(db, databaseId)).values : null;
}

/** A row as it was before a change, and after. */
export interface RowChange {
  databaseId: string;
  rowId: string;
  /** Values by column id; null for a new row. */
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  /** The operation in the change record that did it, so that what follows names its cause. A new row needs none. */
  operationId?: string;
}

/** Captures the enabled row-added subscriptions on the same commit as the row. */
export function queueRowCreation(tx: DbLike, databaseId: string, rowId: string) {
  const automationIds = tx
    .select()
    .from(automations)
    .where(and(eq(automations.databaseId, databaseId), eq(automations.enabled, true)))
    .all()
    .filter((a) => automationTriggerSchema.safeParse(a.trigger).data?.type === "row_added")
    .map((a) => a.id);
  if (automationIds.length) tx.insert(rowCreationEvents).values({ rowId, databaseId, automationIds }).run();
}

const enabledFor = (db: DbLike, databaseId: string) =>
  db
    .select()
    .from(automations)
    .where(and(eq(automations.databaseId, databaseId), eq(automations.enabled, true)))
    .all();

/** With an event alone, return the candidates before a row's new values are known. */
export function matchingRowAutomations(db: DbLike, change: RowChange | { databaseId: string; event: "row_added" | "property_changed" }): AutomationRow[] {
  const list = enabledFor(db, change.databaseId);
  if (!list.length) return [];
  const event = "event" in change ? change.event : change.before === null ? "row_added" : "property_changed";
  let properties: ReturnType<typeof listProperties> | undefined;
  return list.filter((a) => {
    const tr = automationTriggerSchema.safeParse(a.trigger).data;
    if (tr?.type !== event) return false;
    if ("event" in change || tr.type === "row_added" || change.before === null) return true;
    const before = change.before[tr.propertyId] ?? null;
    const after = change.after[tr.propertyId] ?? null;
    if (JSON.stringify(before) === JSON.stringify(after)) return false;
    if (tr.to === null) return true;
    properties ??= listProperties(db, change.databaseId);
    const prop = properties.find((p) => p.id === tr.propertyId);
    return !!prop && cellText(prop, after, new Map()).trim().toLowerCase() === tr.to.trim().toLowerCase();
  });
}

const automationConfiguration = (a: AutomationRow) => canonicalPayloadHash([a.createdBy, a.name, a.trigger, a.steps]);

/** Those a change sets off, for a run later: an automation that was changed by then doesn't run. */
export function captureRowCommand(db: DbLike, change: RowChange) {
  return matchingRowAutomations(db, change).map((a) => ({ id: a.id, configuration: automationConfiguration(a) }));
}

/**
 * Runs database automations: on row changes the API reports, and every minute for dates reached. Steps run one
 * automation after the other, in the background, and each run is logged with its error if a step failed.
 */
export function createAutomations(app: FastifyInstance) {
  const { db } = app;
  let queue: Promise<void> = Promise.resolve();

  /**
   * Runs an automation's steps on a row, or on none (on a schedule). `key` makes it run once for that key. `reaction`:
   * the change that set it off; none for a time that came.
   */
  async function run(matched: AutomationRow, rowId: string | null, key: string | null = null, reaction?: ReturnType<typeof reactionTo>) {
    // A queued trigger may outlive a pause, edit, or deletion of the automation it matched.
    const a = db.select().from(automations).where(eq(automations.id, matched.id)).get();
    if (
      !a?.enabled ||
      a.createdBy !== matched.createdBy ||
      a.name !== matched.name ||
      !isDeepStrictEqual(a.trigger, matched.trigger) ||
      !isDeepStrictEqual(a.steps, matched.steps)
    )
      return;
    const runId = randomUUID();
    if (key) {
      // Claimed first: a date sets an automation off only once, even if two checks overlap.
      const claimed = db
        .insert(automationRuns)
        .values({
          id: runId,
          automationId: a.id,
          rowId,
          key,
          error: ["row-added:", "mobile-command:", "many-rows:"].some((begin) => key.startsWith(begin)) ? t("automation.creationInterrupted") : null,
        })
        .onConflictDoNothing()
        .returning()
        .get();
      if (!claimed) return;
    }
    let error: string | null = null;
    let pause = false;
    try {
      const { author, error: accountError } = automationRunAccount(db, a);
      if (!author) {
        pause = true;
        throw new Error(accountError);
      }
      const runner = actingAs(author, author.locale);
      runner.anonymous = false;
      runner.headers[AUTOMATION_HEADER] = "1";
      await withChangeOrigin({ source: "automation", executor: { type: "automation", id: a.id }, ...reaction }, () =>
        runButton(
          app,
          runner,
          automationButton(a, rowId),
          { source: { kind: "block", pageId: rowId ?? a.databaseId, blockId: "" }, form: {}, now: localNow(new Date()) },
          key?.startsWith("mobile-command:") ? `${key}:${a.id}` : undefined,
        ),
      );
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      app.log.warn({ err, automation: a.id }, "An automation failed");
    }
    // A deletion while a step was running removes the automation and its history together.
    if (!db.select({ id: automations.id }).from(automations).where(eq(automations.id, a.id)).get()) return;
    db.transaction((tx) => {
      if (pause) tx.update(automations).set({ enabled: false }).where(eq(automations.id, a.id)).run();
      if (key) tx.update(automationRuns).set({ error }).where(eq(automationRuns.id, runId)).run();
      else tx.insert(automationRuns).values({ id: runId, automationId: a.id, rowId, error }).run();
    });
    pruneAutomationRuns(db, a.id);
  }

  /**
   * Reports a row added or changed by someone (not by an automation). Resolves when the automations it set off are
   * done, or after `wait` ms: the request answers with their changes when they are quick, and doesn't hang otherwise.
   */
  async function rowChanged(change: RowChange, wait = 2000) {
    const list = matchingRowAutomations(db, change);
    if (!list.length) return;
    const reaction = change.before === null || change.operationId ? reactionTo(db, change.rowId, change.operationId) : { depth: 1, causeId: null };
    const done = (queue = queue.then(async () => {
      for (const a of list) await run(a, change.rowId, null, reaction);
    }));
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, wait).unref())]);
  }

  /** `commandId`: the command of the device, which is the operation in the change record. */
  async function runCommandEvent(
    eventId: string,
    commandId: string | undefined,
    databaseId: string,
    rowId: string,
    subscriptions: ReturnType<typeof captureRowCommand>,
  ) {
    const done = (queue = queue
      .catch((err) => app.log.warn({ err }, "An automation dispatch failed"))
      .then(async () => {
        if (!getRowPage(db, databaseId, rowId)) return;
        const reaction = reactionTo(db, rowId, commandId);
        for (const { id, configuration } of subscriptions) {
          const a = db.select().from(automations).where(eq(automations.id, id)).get();
          if (a?.databaseId === databaseId && automationConfiguration(a) === configuration) await run(a, rowId, `mobile-command:${eventId}`, reaction);
        }
      }));
    await done;
  }

  /** Runs what a change of many rows set off on these of them (`automations` of its rows, written with the change), each once. */
  async function rowsChanged(rows: { operationId: string; rowId: string }[]) {
    await (queue = queue
      .catch((err) => app.log.warn({ err }, "An automation dispatch failed"))
      .then(async () => {
        for (const { operationId, rowId } of rows) {
          const which = and(eq(rowOperationRows.operationId, operationId), eq(rowOperationRows.rowId, rowId));
          try {
            const line = db
              .select({ databaseId: rowOperations.databaseId, automations: rowOperationRows.automations })
              .from(rowOperationRows)
              .innerJoin(rowOperations, eq(rowOperations.id, rowOperationRows.operationId))
              .where(which)
              .get();
            if (!line?.automations) continue;
            const { databaseId } = line;
            if (getRowPage(db, databaseId, rowId)) {
              const reaction = reactionTo(db, rowId, operationId);
              for (const { id, configuration } of line.automations) {
                const a = db.select().from(automations).where(eq(automations.id, id)).get();
                if (a?.databaseId === databaseId && automationConfiguration(a) === configuration)
                  await run(a, rowId, `many-rows:${operationId}:${rowId}`, reaction);
              }
            }
            db.update(rowOperationRows).set({ automations: null }).where(which).run();
          } catch (err) {
            app.log.warn({ err }, "Automations could not follow a change of many rows");
          }
        }
      }));
  }

  /** At the start: runs what a stop of the server left of changes of many rows. */
  const resumeRowsChanged = () =>
    rowsChanged(
      db
        .select({ operationId: rowOperationRows.operationId, rowId: rowOperationRows.rowId })
        .from(rowOperationRows)
        .where(isNotNull(rowOperationRows.automations))
        .orderBy(sql`rowid`)
        .all(),
    );

  let draining: Promise<void> | null = null;
  function drainRowCreations() {
    draining ??= (queue = queue
      .catch((err) => app.log.warn({ err }, "An automation dispatch failed"))
      .then(async () => {
        for (;;) {
          const events = db.select().from(rowCreationEvents).limit(100).all();
          if (!events.length) return;
          for (const event of events) {
            if (getRowPage(db, event.databaseId, event.rowId)) {
              for (const id of event.automationIds) {
                const a = db.select().from(automations).where(eq(automations.id, id)).get();
                if (a?.databaseId === event.databaseId && automationTriggerSchema.safeParse(a.trigger).data?.type === "row_added")
                  await run(a, event.rowId, `row-added:${event.rowId}`, reactionTo(db, event.rowId));
              }
            }
            db.delete(rowCreationEvents).where(eq(rowCreationEvents.rowId, event.rowId)).run();
          }
        }
      })).finally(() => {
      draining = null;
    });
    return draining;
  }

  /** Sets off "date reached" automations whose date arrived, and scheduled ones whose time came. */
  async function tick(now = new Date()) {
    const list = db.select().from(automations).where(eq(automations.enabled, true)).all();
    for (const a of list) {
      const trigger = automationTriggerSchema.safeParse(a.trigger);
      if (trigger.success && trigger.data.type === "schedule") {
        // The last time it was due, unless before the automation existed or long gone (the server was off).
        const since = new Date(Math.max(now.getTime() - TOO_LATE, a.createdAt.getTime()));
        const at = nextScheduledRun(trigger.data, new Date(since.getTime() - 1));
        if (at && at <= now) await run(a, null, `schedule:${at.toISOString()}`);
        continue;
      }
      if (!trigger.success || trigger.data.type !== "date_reached") continue;
      const propertyId = trigger.data.propertyId;
      const properties = listProperties(db, a.databaseId);
      if (!properties.some((p) => p.id === propertyId && p.type === "date")) continue;
      for (const page of listRowPages(db, a.databaseId)) {
        const value = toRow(page, properties).values[propertyId] as { start?: string } | null;
        if (!value?.start) continue;
        const at = dateMoment(value.start);
        // Dates from before the automation existed, or long gone, don't count.
        if (at > now || at < a.createdAt || now.getTime() - at.getTime() > TOO_LATE) continue;
        await run(a, page.id, `${page.id}:${value.start}`);
      }
    }
  }

  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void drainRowCreations()
      .then(() => tick())
      .catch((err) => app.log.warn({ err }, "Couldn't check the automations"))
      .finally(() => (running = false));
  }, 60_000);
  timer.unref();

  return {
    rowChanged,
    runCommandEvent,
    rowsChanged,
    resumeRowsChanged,
    drainRowCreations,
    tick,
    /** Resolves once the runs set off so far are done (for tests). */
    idle: () => queue,
    stop: () => clearInterval(timer),
  };
}

export type Automations = ReturnType<typeof createAutomations>;
