import { randomUUID } from "node:crypto";
import { createRowInput, rowInput, t, type MobileActionSource, type RunButtonInput } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import {
  automationButton,
  automationRunAccount,
  localNow,
  manualAutomationButton,
  matchingRowAutomations,
  pruneAutomationRuns,
  rowSnapshot,
  setAutomationEnabled,
  type AutomationRow,
  type RowChange,
} from "../../../automations.js";
import { newOperation, reactionTo } from "../../../change-context.js";
import { buttonExecution, readButton, type ButtonContext, type ButtonOperation } from "../../../buttons.js";
import { writeInitialContent, type Collab } from "../../../collab.js";
import type { DbLike } from "../../../db/index.js";
import { automationRuns, pages, users } from "../../../db/schema.js";
import { recordAgentVersion } from "../../../history.js";
import { guestForbidden, guestRefused, isGuest } from "../../../guests.js";
import { HttpError, parseBody } from "../../../http.js";
import { assertUnlocked } from "../../../locks.js";
import { markdownBody, parseMarkdown } from "../../../markdown-in.js";
import { insertPage, requireNewPageDestination } from "../../../page-creation.js";
import { isTrashed, requirePageRole } from "../../../permissions.js";
import { recordChanges } from "../../../row-changes.js";
import { insertRow, prepareRowEdit, requireDatabase, requireRow, writeRowEdit } from "../../../row-creation.js";
import { makesRowsInPart } from "../../../row-rights.js";
import { newUnreservedPageId } from "../../../page-ids.js";
import type { UserRow } from "../../../users.js";
import { mobileActionBrowserRoutes } from "../../access/operations.js";
import { enqueueEffect } from "../../commands/effects.js";
import type { ActionHandler } from "../../commands/handlers.js";
import { commandTime, invalidCommand } from "../../commands/revisions.js";
import { definitionDeleted, definitionEdited, definitionTokens, onlineOnly, queueAvailability, readDefinition, trashedActionTarget } from "./definitions.js";
import type { ActionDelivery } from "./effects.js";

function pressWallClock(instant: number, submitted: string) {
  const offset = submitted.slice(-6);
  const minutes = submitted.endsWith("Z") ? 0 : Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4, 6));
  const sign = offset.startsWith("-") ? -1 : 1;
  return new Date(instant + sign * minutes * 60_000).toISOString().slice(0, 16);
}

export function actionHandler(app: {
  config: Pick<FastifyInstance["config"], "appSecret" | "appUrl">;
  collab: Collab | null;
  liveEvents?: Pick<FastifyInstance["liveEvents"], "routePageCreationSeparately">;
}): ActionHandler {
  return ({ tx, actor, now }, command) => {
    if (Object.keys(command.base).length) throw invalidCommand();
    const { userId } = actor;
    const user = tx.select().from(users).where(eq(users.id, userId)).get()!;
    if (isGuest(user) && guestRefused("POST", mobileActionBrowserRoutes[command.type])) throw guestForbidden();
    const { payload } = command;
    const source: MobileActionSource =
      "source" in payload ? payload.source : { kind: "automation", databaseId: payload.databaseId, automationId: payload.automationId };
    const tokens = definitionTokens(tx, actor, source, app.config.appSecret);
    if (!tokens.matchesSource(payload.definitionRevision)) throw invalidCommand();
    const observation = readDefinition(tx, userId, source);
    const { page, definition } = observation;
    if (!definition) throw definitionDeleted();
    if (command.type === "form.submit" && "button" in definition && !definition.button.config.form) throw definitionDeleted();
    const revision = tokens.issue(observation);
    if (revision !== payload.definitionRevision && tokens.issue(observation, true) !== payload.definitionRevision) throw definitionEdited();

    if ("automation" in definition && (command.type === "automation.pause" || command.type === "automation.resume")) {
      const automation = setAutomationEnabled(tx, definition.automation, userId, command.type === "automation.resume");
      return { target: { id: tokens.id, revision, fields: {} }, action: { open: null, created: [], enabled: automation.enabled } };
    }

    const automation = "automation" in definition ? definition.automation : null;
    const rowId = command.type === "automation.run" ? (command.payload.rowId ?? null) : null;
    if (automation && rowId) {
      const { chain } = requirePageRole(tx, userId, rowId, "editor", { includeTrashed: true });
      if (isTrashed(chain)) throw trashedActionTarget();
    }
    if ("button" in definition && source.kind === "block") {
      // The persisted definition supplies the revision. An unsaved edit may already be visible in the editor.
      const live = readButton(tx, app.collab, page, source);
      if (!live) throw definitionDeleted();
      if (tokens.issue({ page, definition: { button: live, settings: live.config } }) !== revision) throw definitionEdited();
    }
    const context = "button" in definition ? definition.button : manualAutomationButton(tx, userId, definition.automation, rowId);

    const press = "now" in payload && payload.now ? Date.parse(payload.now) : NaN;
    const issued = commandTime(command.id);
    const pressedAt = press >= issued - 60_000 && press <= now ? press : Math.min(issued, now);
    const input = "source" in payload ? { now: pressWallClock(pressedAt, payload.now), form: payload.form } : { now: localNow(new Date(pressedAt)), form: {} };
    const execution = new ActionExecution(app.config.appUrl, now, pressedAt);
    const button = "source" in payload && (payload.source.kind === "block" ? payload.source.blockId : payload.source.propertyId);
    const change: StepChange = button
      ? { source: "button", executor: { type: "button", id: button } }
      : { source: "automation", executor: { type: "automation", id: automation!.id } };
    const run = () => execution.run(tx, user, context, input, automation && { automation, rowId }, change);
    const result = app.liveEvents ? app.liveEvents.routePageCreationSeparately(run) : run();
    if (execution.deliveries.length) enqueueEffect(tx, actor, command.id, { type: "action", deliveries: execution.deliveries });
    return {
      target: { id: tokens.id, revision, fields: {} },
      action: { ...result, now: input.now },
    };
  };
}

function assertLive(access: { chain: Parameters<typeof isTrashed>[0] }) {
  if (isTrashed(access.chain)) throw trashedActionTarget();
}

type StepChange = Pick<ChangeContext, "source" | "executor"> & Partial<Pick<ChangeContext, "depth" | "causeId">>;

/** Resolves row subscriptions at the step that matches them, before later steps can change their inputs. */
class ActionExecution {
  readonly deliveries: ActionDelivery[] = [];

  constructor(
    private readonly appUrl: string,
    private readonly now: number,
    private readonly pressedAt: number,
  ) {}

  run(
    tx: DbLike,
    user: UserRow,
    context: ButtonContext,
    input: Pick<RunButtonInput, "form" | "now">,
    run: { automation: AutomationRow; rowId: string | null } | null,
    change: StepChange,
  ) {
    if (queueAvailability(tx, user.id, context.config.steps) === "online_only") throw onlineOnly();
    const runId = run && randomUUID();
    let pendingWebhook = false;
    const steps = buttonExecution(tx, this.appUrl, { user, anonymous: false }, context, input, () => this.pressedAt);
    let next = steps.next();
    while (!next.done) {
      const operation = next.value;
      let result: { id: string; title: string } | undefined;
      try {
        if (operation.type === "webhook") {
          this.deliveries.push({ ...operation, runId });
          pendingWebhook = true;
        } else {
          // A failed step rolls back its writes before an automation handles its error.
          result = tx.transaction((write) => this.perform(write, newOperation(change.source, user.id, change), user.id, operation, run !== null));
        }
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        steps.throw(error);
        throw error;
      }
      next = steps.next(result);
    }
    if (run && runId) {
      this.recordRun(tx, run.automation, run.rowId, pendingWebhook ? t("automation.creationInterrupted") : null, runId);
      if (pendingWebhook) this.deliveries.push({ type: "finish_run", runId });
    }
    return next.value;
  }

  /** Each step is an operation of its own in the change record, as on the web, where it is a request. */
  private perform(tx: DbLike, change: ChangeContext, userId: string, operation: Exclude<ButtonOperation, { type: "webhook" }>, fromAutomation: boolean) {
    switch (operation.type) {
      case "add_row": {
        const { databaseId } = operation;
        if (!makesRowsInPart(tx, userId, databaseId)) assertLive(requireDatabase(tx, userId, databaseId, "editor", { includeTrashed: true }));
        const row = recordChanges(tx, change, () =>
          insertRow(tx, { ...parseBody(createRowInput, { values: operation.values }), id: newUnreservedPageId(tx), databaseId, userId }),
        );
        if (operation.markdown) this.body(tx, userId, row.id, operation.markdown);
        this.deliveries.push({ type: "row_created", rowId: row.id });
        if (!fromAutomation) this.rowChanged(tx, { databaseId, rowId: row.id, before: null, after: rowSnapshot(tx, databaseId, row.id)! });
        const title = tx.select({ title: pages.title }).from(pages).where(eq(pages.id, row.id)).get()!.title;
        return { id: row.id, title };
      }
      case "update_row": {
        const { databaseId, rowId } = operation;
        assertLive(requirePageRole(tx, userId, rowId, "editor", { includeTrashed: true }));
        assertUnlocked(requireRow(tx, userId, databaseId, rowId, "editor").page);
        const input = parseBody(rowInput, { values: operation.values });
        const edit = prepareRowEdit(tx, userId, databaseId, rowId, input);
        const before = !fromAutomation && rowSnapshot(tx, databaseId, rowId);
        recordChanges(tx, change, () => writeRowEdit(tx, userId, databaseId, rowId, edit));
        const after = before && rowSnapshot(tx, databaseId, rowId);
        if (before && after) this.rowChanged(tx, { databaseId, rowId, before, after, operationId: change.operationId });
        return;
      }
      case "create_page": {
        assertLive(requirePageRole(tx, userId, operation.parentId, "editor", { includeTrashed: true }));
        requireNewPageDestination(tx, userId, operation);
        const made = insertPage(tx, newUnreservedPageId(tx), userId, operation);
        this.deliveries.push({ type: "page_created", pageId: made.id });
        this.deliveries.push({ type: "link", parentId: operation.parentId, pageId: made.id });
        return made;
      }
      case "write_content":
        this.body(tx, userId, operation.pageId, operation.markdown);
        tx.update(pages)
          .set({ updatedAt: new Date(this.now), updatedBy: userId })
          .where(eq(pages.id, operation.pageId))
          .run();
        return;
    }
  }

  private body(tx: DbLike, userId: string, pageId: string, markdown: string) {
    // As a request of the API: a step can repeat a long cell many times over.
    parseBody(markdownBody, { markdown });
    const stored = writeInitialContent(tx, pageId, parseMarkdown(markdown));
    recordAgentVersion(tx, pageId, stored, userId);
    this.deliveries.push({ type: "content", pageId, content: stored });
  }

  private rowChanged(tx: DbLike, change: RowChange) {
    for (const automation of matchingRowAutomations(tx, change)) {
      const { author, error } = automationRunAccount(tx, automation);
      if (!author) {
        setAutomationEnabled(tx, automation, automation.createdBy, false);
        this.recordRun(tx, automation, change.rowId, error);
        continue;
      }
      const ctx = automationButton(automation, change.rowId);
      try {
        this.run(
          tx,
          author,
          ctx,
          { now: localNow(new Date(this.pressedAt)), form: {} },
          { automation, rowId: change.rowId },
          {
            source: "automation",
            executor: { type: "automation", id: automation.id },
            ...reactionTo(tx, change.rowId, change.operationId),
          },
        );
      } catch (error) {
        if (!(error instanceof HttpError) || error.code === "online_only" || error.statusCode >= 500) throw error;
        this.recordRun(tx, automation, change.rowId, error.message);
      }
    }
  }

  private recordRun(tx: DbLike, automation: AutomationRow, rowId: string | null, error: string | null, id = randomUUID()) {
    tx.insert(automationRuns)
      .values({ id, automationId: automation.id, rowId, error, createdAt: new Date(this.now) })
      .run();
    pruneAutomationRuns(tx, automation.id);
  }
}
