import { z } from "zod";
import { buttonConfigSchema, runButtonInput } from "./buttons.js";
import { automationInput } from "./automations.js";

const id = z.string().min(1).max(128);
const pressTime = z.iso.datetime({ offset: true }).refine((value) => /(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value));
const block = runButtonInput.shape.source.options[0].strict().extend({ pageId: id, blockId: id });
const column = runButtonInput.shape.source.options[1].strict().extend({ databaseId: id, propertyId: id, rowId: id });
const source = z.discriminatedUnion("kind", [block, column]);
const automation = z.strictObject({ databaseId: id, automationId: id });
export const mobileActionRevisionQuery = z.discriminatedUnion("kind", [block, column, automation.extend({ kind: z.literal("automation") })]);
export const mobileActionRevisionToken = z.string().regex(/^0\.0\.[a-f0-9]{64}\.[a-f0-9]{64}$/);
const execution = runButtonInput
  .strict()
  .extend({ source, now: pressTime, form: z.record(z.string(), z.json()).default({}), definitionRevision: mobileActionRevisionToken });
const automationCommand = automation.extend({ definitionRevision: mobileActionRevisionToken });

export const mobileActionPayloads = {
  "button.press": execution,
  "form.submit": execution,
  "automation.run": automationCommand.extend({ rowId: id.optional(), now: z.union([pressTime, runButtonInput.shape.now]).optional() }),
  "automation.pause": automationCommand,
  "automation.resume": automationCommand,
} as const;

export const mobileActionRevisionSchema = z.strictObject({
  incarnation: z.string().regex(/^[a-f0-9]{32}$/),
  revision: mobileActionRevisionToken,
  availability: z.enum(["queueable", "online_only"]),
  definition: z.union([automationInput.strict(), buttonConfigSchema.strict()]),
});

export const mobileActionResultSchema = z.strictObject({
  open: z.string().nullable(),
  created: z.array(z.strictObject({ id, title: z.string() })),
  now: runButtonInput.shape.now.optional(),
  enabled: z.boolean().optional(),
});

export type MobileActionType = keyof typeof mobileActionPayloads;
export type MobileActionSource = z.infer<typeof mobileActionRevisionQuery>;
export type MobileActionResult = z.infer<typeof mobileActionResultSchema>;
