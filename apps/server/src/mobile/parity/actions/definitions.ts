import { createHmac, timingSafeEqual } from "node:crypto";
import { automationInput, t, type ButtonConfig, type ButtonStep, type MobileActionSource } from "@nibloft/shared";
import { sql } from "drizzle-orm";
import { automationButton, automationRunAccount, matchingRowAutomations, readAutomation, type AutomationRow } from "../../../automations.js";
import { readButton, requireButtonSource, type ButtonContext } from "../../../buttons.js";
import { listRowTemplates } from "../../../databases.js";
import type { DbLike } from "../../../db/index.js";
import { HttpError } from "../../../http.js";
import { canonicalPayloadHash } from "../../../page-creation.js";
import type { PageMeta } from "../../../pages.js";
import { databaseAccess, isTrashed } from "../../../permissions.js";
import { requireRowMaker } from "../../../row-rights.js";
import { readsWhole } from "../../../presentations.js";
import { templatesOfPart } from "../../../database-part.js";
import { requireDatabase, requireRow } from "../../../row-creation.js";
import type { Actor } from "../../commands/revisions.js";
import type { z } from "zod";

export const definitionEdited = () => new HttpError(409, "definition_edited", t("mobileAction.definitionEdited"));
export const definitionDeleted = () => new HttpError(409, "definition_deleted", t("mobileAction.definitionDeleted"));
export const onlineOnly = () => new HttpError(409, "online_only", t("mobileAction.onlineOnly"));
export const trashedActionTarget = () => new HttpError(409, "target_trashed", t("mobileAction.targetTrashed"));

type Definition = { button: ButtonContext; settings: ButtonConfig } | { automation: AutomationRow; settings: z.output<typeof automationInput> };
type Observation = { page: PageMeta; definition: Definition | null };

export function readDefinition(tx: DbLike, userId: string, source: MobileActionSource): Observation {
  if (source.kind === "automation") {
    const { page, chain } = requireDatabase(tx, userId, source.databaseId, "editor", { includeTrashed: true });
    if (isTrashed(chain)) throw trashedActionTarget();
    const automation = readAutomation(tx, source.automationId);
    if (automation?.databaseId !== page.id) return { page, definition: null };
    return { page, definition: { automation, settings: automationInput.parse(automation) } };
  }
  const { page, chain } = requireButtonSource(tx, userId, source, true);
  if (isTrashed(chain)) throw trashedActionTarget();
  const button = readButton(tx, null, page, source);
  return { page, definition: button && { button, settings: button.config } };
}

/** Whether somebody is sent a button without its steps: that of a column of a database they don't have the whole of. */
export const stepsWithheld = (tx: DbLike, userId: string, source: MobileActionSource) => source.kind === "column" && !readsWhole(tx, userId, source.databaseId);

export function definitionTokens(tx: DbLike, actor: Actor, source: MobileActionSource, secret: string) {
  const anchor = source.kind === "block" ? source.pageId : source.databaseId;
  const id = source.kind === "block" ? source.blockId : source.kind === "column" ? source.propertyId : source.automationId;
  const sign = (hash: string) =>
    createHmac("sha256", secret)
      .update(canonicalPayloadHash(["mobile-action-definition-v1", actor, source, hash]))
      .digest("hex");
  return {
    id,
    matchesSource(revision: string) {
      const [, , hash, proof] = revision.split(".");
      return timingSafeEqual(Buffer.from(proof!, "hex"), Buffer.from(sign(hash!), "hex"));
    },
    issue(observation: ReturnType<typeof readDefinition>, known = false) {
      const version = tx.get<{ version: string }>(sql`
        SELECT version FROM mobile_action_versions WHERE kind = ${source.kind} AND page_id = ${anchor} AND action_id = ${id}
      `)?.version;
      const definition = observation.definition!;
      const settings =
        "automation" in definition
          ? { name: definition.settings.name, trigger: definition.settings.trigger, steps: definition.settings.steps }
          : definition.settings;
      const hash = canonicalPayloadHash([version ?? null, observation.page.createdAt.getTime(), settings]);
      // Of a button whose steps aren't sent, without them. `known`: the earlier form, for one pressed without a connection.
      const sent = known || !stepsWithheld(tx, actor.userId, source) ? hash : sign(`steps:${hash}`);
      return `0.0.${sent}.${sign(sent)}`;
    },
  };
}

/** Of somebody who may make rows in some projects only: the one they are told of. */
function defaultActionTemplate(tx: DbLike, userId: string, database: { id: string; defaultTemplateId: string | null }) {
  const { id, defaultTemplateId } = database;
  if (!defaultTemplateId) return false;
  const access = databaseAccess(tx, userId, id);
  return (access?.kind === "part" ? templatesOfPart(tx, access) : listRowTemplates(tx, id)).some((template) => template.id === defaultTemplateId);
}

export function queueAvailability(tx: DbLike, userId: string, steps: ButtonStep[], button?: ButtonContext) {
  let sendingWebhook = false;
  for (const step of steps) {
    // The browser stops if a webhook fails. Later steps would need its response before committing.
    if (step.type === "webhook") sendingWebhook = true;
    else if (sendingWebhook) return "online_only";
    if (step.type === "create_page" && step.templateId) return "online_only";
    if (step.type === "add_row") {
      try {
        const { page } = requireRowMaker(tx, userId, step.databaseId);
        if (defaultActionTemplate(tx, userId, page)) return "online_only";
        if (button && hasOnlineAutomation(tx, page.id, "row_added")) return "online_only";
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
      }
    }
    if (step.type === "update_row" && button?.row) {
      const { databaseId, id } = button.row;
      try {
        const { page } = requireRow(tx, userId, databaseId, id, "editor");
        if (!page.locked && hasOnlineAutomation(tx, databaseId, "property_changed")) return "online_only";
      } catch (error) {
        if (!(error instanceof HttpError) || error.statusCode !== 404) throw error;
      }
    }
  }
  return "queueable";
}

function hasOnlineAutomation(tx: DbLike, databaseId: string, event: "row_added" | "property_changed") {
  for (const automation of matchingRowAutomations(tx, { databaseId, event })) {
    const { author } = automationRunAccount(tx, automation);
    // Automation steps do not trigger another automation.
    if (author && queueAvailability(tx, author.id, automationButton(automation, null).config.steps) === "online_only") return true;
  }
  return false;
}

export function definitionAvailability(tx: DbLike, userId: string, definition: Definition) {
  return "button" in definition
    ? queueAvailability(tx, userId, definition.button.config.steps, definition.button)
    : queueAvailability(tx, userId, automationButton(definition.automation, null).config.steps);
}
