import { AUDIT_CATEGORIES, updateMeInput, updatePluginInput, updateUserInput } from "@nibloft/shared";
import { notInArray } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { auditEvents } from "../../../db/schema.js";
import { parseBody } from "../../../http.js";

export const mobileProfileInput = updateMeInput.pick({ name: true, locale: true, dateOrder: true });
export const mobileMembershipInput = updateUserInput.pick({ role: true, disabled: true }).strict();
export const mobilePluginInput = updatePluginInput.pick({ enabled: true }).strict();

const empty = z.strictObject({});

export function deviceActionBody(req: FastifyRequest) {
  parseBody(empty, req.body ?? {});
}

// The operator log does not expose another account's authentication or credential metadata.
export const mobileAuditFilter = () =>
  notInArray(auditEvents.action, [
    ...AUDIT_CATEGORIES.auth,
    ...AUDIT_CATEGORIES.account.filter((action) => action !== "account.created" && action !== "account.deleted"),
    "user.two_factor_reset",
  ]);
