import { z } from "zod";
import { createRowInput, rowInput } from "./databases.js";
import { mobileCatalogWatermarkSchema } from "./mobile-catalog.js";
import { createPageInput, movePageInput, updatePageInput } from "./pages.js";

export const MOBILE_COMMAND_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const MOBILE_COMMAND_FUTURE_MS = 5 * 60_000;
export const MOBILE_COMMAND_BATCH_MAX = 50;

const id = z.string().min(1).max(128);
const targetId = z.uuid().regex(/^[a-f0-9-]+$/);
const commandId = z.uuidv7().regex(/^[a-f0-9-]+$/);
const field = z.string().min(1).max(132);
const revision = z.string().regex(/^(0|[1-9]\d{0,15})\.(0|[1-9]\d{0,15})\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
const base = z.union([revision, z.strictObject({ commandId })]);
const envelope = {
  id: commandId,
  dependsOn: z.array(commandId).max(MOBILE_COMMAND_BATCH_MAX),
  base: z.record(field, base),
};

const command = <T extends string, P extends z.ZodType>(type: T, payload: P) => z.strictObject({ ...envelope, type: z.literal(type), payload });

export const mobileCommandSchema = z.discriminatedUnion("type", [
  command("page.create", createPageInput.omit({ templateId: true }).strict().extend({ id: targetId })),
  command("page.rename", z.strictObject({ id, title: updatePageInput.shape.title.unwrap() })),
  command("page.move", movePageInput.strict().extend({ id })),
  command("row.create", createRowInput.omit({ templateId: true }).strict().extend({ id: targetId, databaseId: id })),
  command("row.setCells", z.strictObject({ id, databaseId: id, values: rowInput.shape.values.unwrap() })),
]);

const incarnation = mobileCatalogWatermarkSchema.shape.incarnation;
export const mobileCommandBatchSchema = z.strictObject({
  incarnation,
  commands: z.array(mobileCommandSchema).min(1).max(MOBILE_COMMAND_BATCH_MAX),
});

export const mobileCommandRevisionQuery = z.strictObject({ id });
const fieldState = z.strictObject({ revision, value: z.json() });
export const mobileCommandTargetSchema = z.strictObject({
  id,
  revision,
  fields: z.record(field, fieldState),
});
export const mobileCommandRevisionSchema = mobileCommandTargetSchema.extend({ incarnation });
export const mobileCommandOutcomeSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ id: commandId, outcome: z.literal("applied"), target: mobileCommandTargetSchema }),
  z.discriminatedUnion("reason", [
    z.strictObject({
      id: commandId,
      outcome: z.literal("refused"),
      reason: z.enum(["no_permission", "target_trashed", "target_deleted", "locked", "validation", "id_reused", "expired", "clock_skew"]),
      message: z.string(),
    }),
    z.strictObject({
      id: commandId,
      outcome: z.literal("refused"),
      reason: z.literal("already_created"),
      message: z.string(),
      current: mobileCommandTargetSchema,
    }),
  ]),
  z.strictObject({ id: commandId, outcome: z.literal("conflicted"), current: mobileCommandTargetSchema }),
  z.strictObject({
    id: commandId,
    outcome: z.literal("blocked"),
    reason: z.enum(["dependency_missing", "dependency_failed", "dependency_cycle"]),
    dependencyId: commandId,
  }),
]);

export const mobileCommandResultsSchema = z.strictObject({ incarnation, outcomes: z.array(mobileCommandOutcomeSchema) });
export const mobileCommandResetSchema = z.strictObject({
  error: z.literal("commands_reset"),
  reason: z.literal("incarnation_changed"),
  message: z.string(),
});

export type MobileCommand = z.infer<typeof mobileCommandSchema>;
export type MobileCommandBatch = z.infer<typeof mobileCommandBatchSchema>;
export type MobileCommandOutcome = z.infer<typeof mobileCommandOutcomeSchema>;
export type MobileCommandTarget = z.infer<typeof mobileCommandTargetSchema>;
