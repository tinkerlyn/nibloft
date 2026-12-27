import { randomUUID } from "node:crypto";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { asc, eq } from "drizzle-orm";
import { automationInput, t } from "@nibloft/shared";
import { z } from "zod";
import { automationRuns, automations } from "../db/schema.js";
import { HttpError, notFound, parseBody, requireUser } from "../http.js";
import { getPageRole } from "../permissions.js";
import { listProperties } from "../databases.js";
import { AUTOMATION_HEADER, localNow, manualAutomationButton, pruneAutomationRuns, readAutomation, setAutomationEnabled, toAutomation } from "../automations.js";
import { requestRunner, runButton } from "../buttons.js";
import { withChangeOrigin } from "../change-context.js";
import { INTERNAL_HEADER, INTERNAL_SECRET } from "../internal.js";
import { requireDatabase } from "../row-creation.js";

/** A database's automations, set up by the people who may edit it. */
export const automationRoutes: FastifyPluginAsync = async (app) => {
  const { db } = app;

  /** The trigger's column must exist, with the right type. */
  function checkTrigger(databaseId: string, input: ReturnType<typeof automationInput.parse>) {
    if (input.trigger.type === "row_added") return;
    if (input.trigger.type === "schedule") {
      const trigger = input.trigger;
      if (trigger.frequency === "weekly" && !trigger.weekdays.length) throw new HttpError(400, "no_weekday", t("recurrence.noWeekday"));
      try {
        new Intl.DateTimeFormat("en", { timeZone: trigger.timeZone });
      } catch {
        throw new HttpError(400, "bad_time_zone", t("recurrence.badTimeZone"));
      }
      if (trigger.endDate && trigger.endDate < trigger.startDate) throw new HttpError(400, "bad_trigger", t("automation.badEndDate"));
      // A schedule has no trigger row. It can add rows, create pages or call webhooks.
      if (input.steps.some((s) => s.type === "update_row")) throw new HttpError(400, "bad_step", t("automation.scheduleNoRow"));
      return;
    }
    const prop = listProperties(db, databaseId).find((p) => p.id === (input.trigger as { propertyId: string }).propertyId);
    if (!prop || (input.trigger.type === "date_reached" && prop.type !== "date")) throw new HttpError(400, "bad_trigger", t("automation.badTrigger"));
  }

  /**
   * An automation runs later with the account's own rights. When a token saves or resumes it, its steps may only
   * name databases, pages and templates the token reaches.
   */
  function checkTargets(req: FastifyRequest, userId: string, steps: unknown) {
    if (!req.tokenScope) return;
    for (const step of automationInput.shape.steps.parse(steps)) {
      const targets = step.type === "add_row" ? [step.databaseId] : step.type === "create_page" ? [step.parentId, step.templateId] : [];
      for (const id of targets) if (id && !getPageRole(db, userId, id)) throw notFound();
    }
  }

  app.get<{ Params: { id: string } }>("/databases/:id/automations", async (req) => {
    const user = requireUser(req);
    const { page: database } = requireDatabase(db, user.id, req.params.id, "editor");
    const list = db.select().from(automations).where(eq(automations.databaseId, database.id)).orderBy(asc(automations.createdAt)).all();
    return { automations: list.map((a) => toAutomation(db, a)) };
  });

  app.post<{ Params: { id: string } }>("/databases/:id/automations", async (req) => {
    const user = requireUser(req);
    const { page: database } = requireDatabase(db, user.id, req.params.id, "editor");
    const input = parseBody(automationInput, req.body);
    checkTrigger(database.id, input);
    checkTargets(req, user.id, input.steps);
    const row = db
      .insert(automations)
      .values({
        id: randomUUID(),
        databaseId: database.id,
        name: input.name,
        enabled: input.enabled,
        trigger: input.trigger,
        steps: input.steps,
        createdBy: user.id,
      })
      .returning()
      .get();
    return { automation: toAutomation(db, row) };
  });

  function own(userId: string, id: string) {
    const row = readAutomation(db, id);
    if (!row) throw notFound();
    requireDatabase(db, userId, row.databaseId, "editor");
    return row;
  }

  // Whoever changes an automation becomes the one it runs as.
  app.put<{ Params: { id: string } }>("/automations/:id", async (req) => {
    const user = requireUser(req);
    const current = own(user.id, req.params.id);
    const input = parseBody(automationInput, req.body);
    checkTrigger(current.databaseId, input);
    checkTargets(req, user.id, input.steps);
    const row = db
      .update(automations)
      .set({ name: input.name, enabled: input.enabled, trigger: input.trigger, steps: input.steps, createdBy: user.id })
      .where(eq(automations.id, current.id))
      .returning()
      .get();
    return { automation: toAutomation(db, row!) };
  });

  // Resuming takes over the run account just like saving an edit. Pausing preserves it.
  app.post<{ Params: { id: string } }>("/automations/:id/enabled", async (req) => {
    const user = requireUser(req);
    const current = own(user.id, req.params.id);
    const { enabled } = parseBody(automationInput.pick({ enabled: true }).required(), req.body);
    if (enabled === current.enabled) return { automation: toAutomation(db, current) };
    if (enabled) checkTargets(req, user.id, current.steps);
    const row = setAutomationEnabled(db, current, user.id, enabled);
    return { automation: toAutomation(db, row) };
  });

  app.post<{ Params: { id: string } }>("/automations/:id/run", { config: { rateLimit: { max: 60, timeWindow: "1 minute" } } }, async (req) => {
    const user = requireUser(req);
    const current = own(user.id, req.params.id);
    const { rowId = null } = parseBody(z.strictObject({ rowId: z.string().min(1).max(128).optional() }), req.body ?? {});
    const context = manualAutomationButton(db, user.id, current, rowId);
    const runner = requestRunner(req);
    runner.headers[AUTOMATION_HEADER] = "1";
    runner.headers[INTERNAL_HEADER] = INTERNAL_SECRET;
    const result = await withChangeOrigin({ source: "automation", executor: { type: "automation", id: current.id } }, () =>
      runButton(app, runner, context, {
        source: { kind: "block", pageId: context.pageId, blockId: "" },
        form: {},
        now: localNow(new Date()),
      }),
    );
    if (readAutomation(db, current.id)) {
      db.insert(automationRuns).values({ id: randomUUID(), automationId: current.id, rowId, error: null }).run();
      pruneAutomationRuns(db, current.id);
    }
    return result;
  });

  app.delete<{ Params: { id: string } }>("/automations/:id", async (req) => {
    const user = requireUser(req);
    const current = own(user.id, req.params.id);
    db.delete(automations).where(eq(automations.id, current.id)).run();
    return { ok: true };
  });
};
