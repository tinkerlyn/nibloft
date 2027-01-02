import { z } from "zod";
import { preservingButtonUpdateInput } from "./button-form-config.js";
import {
  anyStatusGroup,
  createPropertyInput,
  createRowInput,
  createViewInput,
  moveRowInput,
  onePlace,
  placeOf,
  rowInput,
  rowPlaceFields,
  optionInput,
  selectOptionSchema,
  updatePropertyInput,
  updateViewInput,
  viewConfigSchema,
  viewOwnerSchema,
  type PropertyConfig,
} from "./databases.js";
import { mobileCatalogWatermarkSchema, mobileCommandFieldRevisionSchema as revision } from "./mobile-catalog.js";
import { localeSchema, updateMeInput } from "./auth.js";
import { setPropertyMeaningInput, severalEntriesSchema } from "./property-meanings.js";
import { BUILTIN_TEMPLATES } from "./gallery.js";
import { accountEmailInput } from "./mail.js";
import { readerPreferencesInput } from "./annotations.js";
import { sidebarInput } from "./sidebar.js";
import { mobileActionPayloads, mobileActionResultSchema, type MobileActionType } from "./mobile-actions.js";
import { commentBodyInput, reactionSign, resolveThreadInput } from "./comments.js";
import { setTaskColumnsInput, taskColumnIds } from "./task-columns.js";
import { checkTaskInput } from "./tasks.js";
import { NOTICES_READ, watchInput, watchPrefsInput } from "./notices.js";
import { createPageInput, movePageInput, reorderFavoritesInput, savedSearchInput, updatePageInput } from "./pages.js";
import { mobileTimerLogDestination, mobileTimerPreferencesPatch } from "./mobile-timer.js";
import { reorderWorkspacesInput } from "./workspaces.js";
import { captureInput } from "./capture.js";
import { BULK_ROWS_MAX } from "./bulk-edit.js";
import { addWebLinkInput, renameWebLinkInput } from "./web-links.js";
import type { PresentationDocument } from "./presentation.js";
import { t } from "./i18n/index.js";

export const MOBILE_COMMAND_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const MOBILE_COMMAND_FUTURE_MS = 5 * 60_000;
export const MOBILE_COMMAND_BATCH_MAX = 50;
/** Optional command response header containing the IDs refused by the storage limit. */
export const MOBILE_STORAGE_LIMITED_COMMANDS_HEADER = "nibloft-storage-limited-commands";
/** These handlers can commit a batch prefix before preparing files outside SQLite, or changing many rows in steps. */
export const MOBILE_COMMAND_FILE_PREPARATION = ["page.restore", "page.duplicate", "row.duplicate", "row.create", "inbox.capture", "rows.setCells"] as const satisfies readonly MobileDeviceCommand["type"][];
export const MOBILE_COMMAND_BATCH_MAX_BYTES = 256 * 1024;
export const MOBILE_CAPTURE_BATCH_MAX_BYTES = 640 * 1024;
export const MOBILE_CAPTURE_RECEIPTS_PER_ACCOUNT = 20_000;
export const MOBILE_COMMAND_REORDER_IDS_MAX = 1000;

const id = z.string().min(1).max(128);
const targetId = z.uuid().regex(/^[a-f0-9-]+$/);
export const mobileCommandIdSchema = z.uuidv7().regex(/^[a-f0-9-]+$/);
const commandId = mobileCommandIdSchema;
const field = z.string().min(1).max(132);
const base = z.union([revision, z.strictObject({ commandId })]);
const envelope = {
  id: commandId,
  dependsOn: z.array(commandId).max(MOBILE_COMMAND_BATCH_MAX),
  base: z.record(field, base),
};

const command = <T extends string, P extends z.ZodType>(type: T, payload: P) => z.strictObject({ ...envelope, type: z.literal(type), payload });

const sidebarCommands = [
  command("favorite.add", z.strictObject({ id })),
  command("favorite.remove", z.strictObject({ id })),
  command("favorites.reorder", reorderFavoritesInput.strict()),
  command("spaces.reorder", reorderWorkspacesInput.strict()),
  command("page.trash", z.strictObject({ id })),
  command("page.restore", z.strictObject({ id })),
  command("page.duplicate", z.strictObject({ id, copyId: targetId })),
] as const;

const viewTarget = { id, databaseId: id, owner: viewOwnerSchema.strict().optional() };
const propertyTarget = { id, databaseId: id };
const settings = z.enum(Object.keys(viewConfigSchema.shape) as [keyof typeof viewConfigSchema.shape, ...(keyof typeof viewConfigSchema.shape)[]]);

const hasButton = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && Object.hasOwn(value, "button");

function withinButtonConfigBudget(config: Record<string, unknown>) {
  const maxDepth = 32;
  const maxValues = 16_384;
  const pending: [unknown, number][] = [[config, 0]];
  let values = 1;
  let textLength = 0;
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [value, depth] = next;
    if (depth > maxDepth) return false;
    if (typeof value === "string") {
      textLength += value.length;
      if (textLength > MOBILE_COMMAND_BATCH_MAX_BYTES) return false;
    }
    if (!value || typeof value !== "object") continue;
    const children = Object.entries(value);
    values += children.length;
    if (values > maxValues) return false;
    for (const [key, child] of children) {
      textLength += key.length;
      if (textLength > MOBILE_COMMAND_BATCH_MAX_BYTES) return false;
      pending.push([child, depth + 1]);
    }
  }
  return true;
}

// Check opaque JSON before the recursive parser and before the fallback can
// strip it. The command endpoint also limits the total serialized batch size.
const buttonUpdateConfig = z
  .custom<Record<string, unknown>>(hasButton)
  .pipe(z.record(z.string(), z.json()))
  .transform((config, ctx): PropertyConfig => {
    const checked = preservingButtonUpdateInput.shape.config.safeParse(config);
    if (!checked.success || !checked.data.button) {
      ctx.addIssue({ code: "custom", message: t("error.buttonSettingsInvalid") });
      return z.NEVER;
    }
    return config as PropertyConfig;
  });
/**
 * An option with a category the device doesn't know, because the server is newer: sent back as it came. The server takes one
 * it doesn't know itself only from an option that has it already.
 */
const anyGroup = { group: anyStatusGroup };
/** An option the device got without its name, sent back in its place: the name and colour stay as stored. */
const keptOption = selectOptionSchema.pick({ id: true }).extend(anyGroup).strict();
const propertyUpdateConfig = z
  .unknown()
  .superRefine((config, ctx) => {
    if (hasButton(config) && !withinButtonConfigBudget(config)) {
      ctx.addIssue({ code: "custom", message: t("error.buttonSettingsInvalid") });
    }
  })
  .pipe(z.union([buttonUpdateConfig, updatePropertyInput.shape.config.unwrap().extend({ options: z.array(z.union([optionInput.extend(anyGroup), keptOption])).max(500).optional() })]));

// Checked by the server's handler with the document's own schema: a wrong one is refused alone, not with its batch, and
// the web app, which loads this file at its start, does without that schema.
const presentationDocument = z.custom<PresentationDocument | null>((value) => typeof value === "object" && !Array.isArray(value));

export const mobileDatabaseCommandSchema = z.discriminatedUnion("type", [
  command("view.create", createViewInput.strict().extend({ ...viewTarget, id: targetId })),
  command(
    "view.update",
    updateViewInput.strict().extend({
      ...viewTarget,
      config: viewConfigSchema.strict().optional(),
      unsetConfig: z.array(settings).max(settings.options.length).optional(),
    }),
  ),
  command("view.delete", z.strictObject(viewTarget)),
  command("property.create", createPropertyInput.strict().extend({ ...propertyTarget, id: targetId })),
  command(
    "property.update",
    updatePropertyInput
      .omit({ position: true })
      .strict()
      .extend({
        ...propertyTarget,
        config: propertyUpdateConfig.optional(),
      }),
  ),
  command("property.setMeaning", setPropertyMeaningInput.safeExtend(propertyTarget)),
  command("property.delete", z.strictObject(propertyTarget)),
  command("properties.reorder", z.strictObject({ id, propertyIds: z.array(id).min(1).max(128) })),
  // The columns of a task list, all three at once. In place of a base it says which ones the person saw: null where there was none.
  command("properties.setTaskColumns", setTaskColumnsInput.safeExtend({ id, expected: taskColumnIds })),
  command("presentation.update", z.strictObject({ databaseId: id, document: presentationDocument })),
  command(
    "row.move",
    moveRowInput
      .partial()
      .strict()
      .extend({ ...propertyTarget, parentId: id.nullable().optional() }),
  ),
]);
export type MobileDatabaseCommand = z.infer<typeof mobileDatabaseCommandSchema>;

export const mobileCommandSchema = z.discriminatedUnion("type", [
  command("page.create", createPageInput.omit({ templateId: true }).strict().extend({ id: targetId, initialSheetId: targetId.optional() })),
  command("page.rename", z.strictObject({ id, title: updatePageInput.shape.title.unwrap() })),
  command("page.move", movePageInput.strict().extend({ id })),
  command("row.create", createRowInput.omit({ templateId: true }).strict().extend({ id: targetId, databaseId: id, initialSheetId: targetId.optional() })),
  command("row.setCells", z.strictObject({
    id,
    databaseId: id,
    values: rowInput.shape.values.unwrap(),
    exactBases: z.literal(true).optional(),
    fileUploadId: z.uuidv7().regex(/^[a-f0-9-]+$/).optional(),
    // The row's place in the manual order, alone (`values` empty) or with cells, as in the web's change of a row. It has no
    // base: the last one to arrive holds.
    ...rowPlaceFields,
  }).refine((payload) => onePlace(payload) && !(payload.fileUploadId && placeOf(payload)))),
  command(
    "preferences.set",
    updateMeInput.pick({ locale: true, dateOrder: true }).extend({
      id: z.literal("preferences"),
      sidebarHidden: sidebarInput.shape.hidden.optional(),
      email: accountEmailInput.strict().optional(),
      /** For what somebody watches by themselves. */
      watch: watchPrefsInput.optional(),
      reader: readerPreferencesInput.optional(),
      // Only an exact base applies; an out-of-date one is a conflict instead of being settled by the edit's time.
      exactBases: z.literal(true).optional(),
    }),
  ),
  command("history.restore", z.object({ id }).passthrough()),
  command("content.import", z.object({ id }).passthrough()),
  command("content.export", z.object({ id }).passthrough()),
  command("button.press", mobileActionPayloads["button.press"]),
  command("form.submit", mobileActionPayloads["form.submit"]),
  command("automation.run", mobileActionPayloads["automation.run"]),
  command("automation.pause", mobileActionPayloads["automation.pause"]),
  command("automation.resume", mobileActionPayloads["automation.resume"]),
]);

const taskAddress = checkTaskInput.pick({ pageId: true, key: true }).strict().extend({ id });
const dueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T(?:[01]\d|2[0-3]):[0-5]\d)?$/)
  .refine((value) => z.iso.date().safeParse(value.slice(0, 10)).success);
const savedSearchCommands = [
  command("savedSearch.create", savedSearchInput.strict().extend({ id: targetId })),
  command("savedSearch.rename", z.strictObject({ id, name: savedSearchInput.shape.name })),
  command("savedSearch.reorder", z.strictObject({ id: z.literal("savedSearches"), ids: z.array(id).max(100) })),
  command("savedSearch.delete", z.strictObject({ id })),
] as const;
export type MobileSavedSearchCommand = z.infer<(typeof savedSearchCommands)[number]>;

/**
 * What a person does with their notices, any number at once, and whether they watch a page or a view. None has a base: the state is
 * theirs alone, and the time of the command decides against what happened later.
 */
const noticeIds = z.array(id).min(1).max(NOTICES_READ);
const allNotices = z.literal("notices");
const noticeCommands = [
  command("notices.read", z.strictObject({ id: allNotices, ids: noticeIds })),
  command("notices.done", z.strictObject({ id: allNotices, ids: noticeIds })),
  command("notices.later", z.strictObject({ id: allNotices, ids: noticeIds, until: z.iso.datetime({ offset: true }).nullable() })),
  command("page.watch", watchInput.extend({ id })),
  /** `databaseId`: the one the view is of. */
  command("view.watch", watchInput.extend({ id, databaseId: id })),
] as const;
export type MobileNoticeCommand = z.infer<(typeof noticeCommands)[number]>;

const personalCommands = [
  ...savedSearchCommands,
  command("task.check", checkTaskInput.strict().extend({ id })),
  command(
    "task.setDueDate",
    taskAddress
      .extend({ date: dueDate.nullable(), timeZone: z.string().min(1).max(64).optional() })
      .refine(({ date, timeZone }) => date === null || timeZone !== undefined),
  ),
  command("task.setAssignees", taskAddress.extend({ userIds: z.array(id), groupIds: z.array(id) })),
  command("comment.create", commentBodyInput.strict().extend({ id: targetId, pageId: id, commentId: targetId })),
  command("comment.reply", commentBodyInput.strict().extend({ id })),
  command("comment.resolve", resolveThreadInput.strict().extend({ id })),
  command("comment.edit", commentBodyInput.strict().extend({ id })),
  command("comment.delete", z.strictObject({ id })),
  command("comment.react", z.strictObject({ id, sign: reactionSign, given: z.boolean() })),
  command("reminder.dismiss", z.strictObject({ id })),
  command("notification.read", z.strictObject({ id })),
  command("notification.dismiss", z.strictObject({ id })),
  ...noticeCommands,
] as const;
const timerCommand = <T extends "timer.start" | "timer.stop">(type: T) =>
  command(type, z.strictObject({ id: commandId, input: z.record(z.string(), z.json()) }));
const timerStart = timerCommand("timer.start");
const timerStop = timerCommand("timer.stop");
const timerLog = command("timer.log", z.strictObject({
  id: commandId,
  input: z.object({ destination: mobileTimerLogDestination.optional() }).catchall(z.json()),
}));

const baseRev = z
  .int()
  .min(0)
  .max(Number.MAX_SAFE_INTEGER - 1);
const durationMs = z.int().min(0).max(8_640_000_000_000_000);
const timerPause = command("timer.pause", z.strictObject({ id: commandId, input: z.strictObject({ baseRev, runningMs: durationMs }) }));
const timerResume = command("timer.resume", z.strictObject({ id: commandId, input: z.strictObject({ baseRev, pausedMs: durationMs }) }));
const timerPrefs = command("timer.prefs.set", z.strictObject({ id: z.literal("timer"), input: mobileTimerPreferencesPatch }));

const incarnation = mobileCatalogWatermarkSchema.shape.incarnation;
export const mobilePersonalCommandSchema = z.discriminatedUnion("type", [
  ...personalCommands,
  timerStart,
  timerStop,
  timerLog,
  timerPause,
  timerResume,
  timerPrefs,
]);
export const mobilePersonalCommandBatch = z.strictObject({ incarnation, commands: z.array(mobilePersonalCommandSchema).min(1).max(MOBILE_COMMAND_BATCH_MAX) });
export type MobilePersonalCommand = z.infer<typeof mobilePersonalCommandSchema>;
export const mobileTimerRequest = {
  start: z.strictObject({ incarnation, command: timerStart }),
  stop: z.strictObject({ incarnation, command: timerStop }),
  log: z.strictObject({ incarnation, command: timerLog, retry: z.literal(true).optional() }),
  pause: z.strictObject({ incarnation, command: timerPause }),
  resume: z.strictObject({ incarnation, command: timerResume }),
  prefs: z.strictObject({ incarnation, command: timerPrefs }),
};
export const mobileCommandBatchSchema = z.strictObject({
  incarnation,
  commands: z.array(mobileCommandSchema).min(1).max(MOBILE_COMMAND_BATCH_MAX),
});

// Current clients use an exhaustive command switch. They opt in to sidebar commands when wired.
export const mobileSidebarCommandSchema = z.discriminatedUnion("type", sidebarCommands);
const pageCommands = [
  command("page.deletePermanently", z.strictObject({ id })),
  command("page.setIcon", z.strictObject({ id, icon: updatePageInput.shape.icon.unwrap() })),
  command("page.setCover", updatePageInput.pick({ cover: true, coverPosition: true, coverCredit: true }).strict().extend({ id })
    .refine(({ cover, coverPosition, coverCredit }) => (cover !== undefined || coverPosition !== undefined) && (cover !== undefined || coverCredit === undefined))),
  command("row.duplicate", z.strictObject({ id, databaseId: id, copyId: targetId })),
] as const;
export const mobilePageCommandSchema = z.discriminatedUnion("type", pageCommands);
// Separate opt-in keeps existing clients' exhaustive page-action maps valid.
export const mobileGalleryCommandSchema = command(
  "gallery.create",
  z.strictObject({
    id: targetId,
    workspaceId: id,
    parentId: id.optional(),
    templateId: z.templateLiteral(["builtin:", z.enum(BUILTIN_TEMPLATES)]),
    locale: localeSchema,
    // Leave room for sample dates on either side of the anchor.
    anchorDate: z.iso.date().refine((value) => value >= "0001-01-01" && value < "9999-01-01"),
    blueprintVersion: z.int().positive(),
  }),
);
export type MobileGalleryCommand = z.infer<typeof mobileGalleryCommandSchema>;
export const mobileCaptureCommandSchema = command("inbox.capture", captureInput.strict().safeExtend({ id: targetId }));
/**
 * What a person adds to the section "Links" of a page by hand, and takes out of it (discovery `commands.links`). `id` is the
 * page; none has a base, as a link is there or isn't. Apart from the other commands, which older apps list in full.
 */
const linkCommands = [
  // `linkId` becomes the link's id, so that a later change can name it before the server has answered.
  command("webLink.add", addWebLinkInput.extend({ id, linkId: targetId })),
  command("webLink.rename", renameWebLinkInput.extend({ id, linkId: id })),
  command("webLink.remove", z.strictObject({ id, linkId: id })),
  command("pageLink.add", z.strictObject({ id, targetId: id })),
  command("pageLink.remove", z.strictObject({ id, targetId: id })),
] as const;
export const mobileLinkCommandSchema = z.discriminatedUnion("type", linkCommands);
export type MobileLinkCommand = z.infer<typeof mobileLinkCommandSchema>;
/**
 * The same values for many rows of a database (discovery `commands.manyRows`): one command, and one operation under its id. It has
 * no base, as each row is judged by itself when it arrives. `ids` are ids only: a device has no use for the keys of rows.
 * Apart from the other commands, which older apps list in full.
 */
export const mobileManyRowsCommandSchema = command(
  "rows.setCells",
  z.strictObject({
    databaseId: id,
    ids: z
      .array(id)
      .min(1)
      .max(BULK_ROWS_MAX)
      .refine((ids) => new Set(ids).size === ids.length, "Name each row once."),
    values: z.record(z.string().min(1).max(64), z.json()).refine((values) => Object.keys(values).length > 0, "Supply at least one cell to edit."),
  }),
);
export type MobileManyRowsCommand = z.infer<typeof mobileManyRowsCommandSchema>;
/** In `written` of a new row: text stands on its page. The other names are those of its fields, `title` and `p:<column>`. */
export const ROW_TEXT = "text";
/**
 * A new row of the batch as the device has it by now: what was written on it since it was made, and comes after it. The row gets
 * the default template of its database, which leaves these fields alone. It stands beside the commands, since it can change
 * between two tries of one command, whose own bytes have to stay as they were.
 */
const mobileNewRow = z.strictObject({ id: targetId, written: z.array(field).max(1000) });
export type MobileNewRow = z.infer<typeof mobileNewRow>;
export const mobileDeviceCommandBatchSchema = mobileCommandBatchSchema.extend({
  /** Discovery `commands.rowTemplates`. A new row that isn't named here starts blank. */
  newRows: z.array(mobileNewRow).max(MOBILE_COMMAND_BATCH_MAX).optional(),
  commands: z
    .array(
      z.discriminatedUnion("type", [
        ...mobileCommandSchema.options,
        ...sidebarCommands,
        ...mobileDatabaseCommandSchema.options,
        ...pageCommands,
        mobileGalleryCommandSchema,
        mobileCaptureCommandSchema,
        ...linkCommands,
        mobileManyRowsCommandSchema,
      ]),
    )
    .min(1)
    .max(MOBILE_COMMAND_BATCH_MAX),
});

export const mobileCommandRevisionQuery = z.union([
  z.strictObject({ id, field: z.enum(["location", "lifecycle", "icon", "cover"]).optional(), trashedLinks: z.literal("1").optional() }),
  z.strictObject({ id, kind: z.literal("view"), databaseId: id, ...viewOwnerSchema.partial().shape }).refine(({ pageId, blockId }) => !!pageId === !!blockId),
  z.strictObject({ ...propertyTarget, kind: z.enum(["property", "rowPosition"]) }),
  z.strictObject({ id, kind: z.enum(["propertyOrder", "presentation"]) }),
]);
export type MobileCommandRevisionQuery = z.infer<typeof mobileCommandRevisionQuery>;
const fieldState = z.strictObject({
  revision,
  value: z.json(),
  /** Of a relation cell, for a device that asks for them: linked rows in the trash. `value` leaves them out. */
  trashed: z.array(id).optional(),
});
export const mobileCommandTargetSchema = z.strictObject({
  id,
  revision,
  fields: z.record(field, fieldState),
});
/** Optional Timer log fields carried inside the existing command target for older clients. */
export const mobileTimerLogReuseFieldsSchema = z.object({
  reused: fieldState.extend({ value: z.literal(true) }),
  rowId: fieldState.extend({ value: id }),
  databaseId: fieldState.extend({ value: id }),
  trashed: fieldState.extend({ value: z.literal(true) }).optional(),
});
export const mobileCommandRevisionSchema = mobileCommandTargetSchema.extend({ incarnation });

/** Most page or row selectors one batched revisions request may name (discovery `commands.revisionsBatch`). */
export const MOBILE_COMMAND_REVISIONS_BATCH_MAX = 100;
/** Largest batched revisions answer, in UTF-8 bytes. A larger one is refused with 400 `batch_too_large`, never cut short. */
export const MOBILE_COMMAND_REVISIONS_BATCH_MAX_BYTES = 2 * 1024 * 1024;
/** Selectors one account may ask for across batched revisions requests in a sliding minute. */
export const MOBILE_COMMAND_REVISIONS_BATCH_ITEMS_PER_MINUTE = 600;
/** The page and row selector of `GET /commands/revisions`, one per batch item. Database selectors stay single requests. */
export const mobileCommandRevisionBatchItem = z.strictObject({ id, field: z.enum(["location", "lifecycle", "icon", "cover"]).optional() });
export type MobileCommandRevisionBatchItem = z.infer<typeof mobileCommandRevisionBatchItem>;
export const mobileCommandRevisionsBatchInput = z.strictObject({
  items: z
    .array(mobileCommandRevisionBatchItem)
    .min(1)
    .max(MOBILE_COMMAND_REVISIONS_BATCH_MAX)
    .refine((items) => new Set(items.map(({ id, field }) => JSON.stringify([id, field ?? null]))).size === items.length, "Name each selector once."),
  /** Adds `trashed` to the relation cells that link rows in the trash (discovery `commands.linkChanges`). */
  trashedLinks: z.literal(true).optional(),
});
/** What the single request would have answered for this selector: its target, or its error status, code and message. */
export const mobileCommandRevisionsBatchResult = z.union([
  z.strictObject({ target: mobileCommandTargetSchema }),
  z.strictObject({ status: z.int().min(400).max(499), error: z.string().regex(/^[a-z0-9_]{1,64}$/), message: z.string().max(1000) }),
]);
/** One answer per selector, in request order. */
export const mobileCommandRevisionsBatchSchema = z.strictObject({
  incarnation,
  results: z.array(mobileCommandRevisionsBatchResult).max(MOBILE_COMMAND_REVISIONS_BATCH_MAX),
});
export type MobileCommandRevisionsBatch = z.infer<typeof mobileCommandRevisionsBatchSchema>;
export const mobileCaptureResultSchema = z.strictObject({
  destination: z.enum(["inbox", "page", "database"]),
  parentId: id,
  fallback: z.literal("destination_unavailable").optional(),
  presetsDiscarded: z.literal(true).optional(),
});
/**
 * What became of the rows of a `rows.setCells`, where it is something else than the values they were given: they have all others.
 * `refused` has the rows that the server refused for the same reason in the same words together, `missing` those that aren't there,
 * or not for this person.
 */
export const mobileManyRowsResultSchema = z.strictObject({
  refused: z.array(z.strictObject({ reason: z.string().max(64), message: z.string(), ids: z.array(id).min(1) })),
  missing: z.array(id),
});
export type MobileManyRowsResult = z.infer<typeof mobileManyRowsResultSchema>;
export const mobileCommandOutcomeSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    id: commandId,
    outcome: z.literal("applied"),
    target: mobileCommandTargetSchema,
    action: mobileActionResultSchema.optional(),
    capture: mobileCaptureResultSchema.optional(),
    rows: mobileManyRowsResultSchema.optional(),
  }),
  z.discriminatedUnion("reason", [
    z.strictObject({
      id: commandId,
      outcome: z.literal("refused"),
      reason: z.enum([
        "no_permission",
        "target_trashed",
        "target_deleted",
        "locked",
        "validation",
        "id_reused",
        "expired",
        "clock_skew",
        "receipt_limit",
        "definition_edited",
        "definition_deleted",
        "online_only",
        // The row that the place names is gone or can't be read: nothing was changed, the cells neither.
        "unknown_place",
        // A file that the comment names isn't on the server, or not any more: one waits a day for its comment.
        "comment_file_missing",
      ]),
      message: z.string(),
      cell: z.strictObject({ rowId: id, propertyId: id }).optional(),
      /** "One entry only": the rows that have more, for the choice between keeping the first entry in each and leaving it. */
      severalEntries: severalEntriesSchema.optional(),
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

export type MobileCommand = z.infer<typeof mobileCommandSchema>;
export type MobileSidebarCommand = z.infer<typeof mobileSidebarCommandSchema>;
export type MobileCaptureCommand = z.infer<typeof mobileCaptureCommandSchema>;
export type MobileCaptureResult = z.infer<typeof mobileCaptureResultSchema>;
export type MobilePageCommand = z.infer<typeof mobilePageCommandSchema>;
export type MobileDeviceCommand =
  | MobileCommand
  | MobileSidebarCommand
  | MobileDatabaseCommand
  | MobilePageCommand
  | MobileGalleryCommand
  | MobileCaptureCommand
  | MobileLinkCommand
  | MobileManyRowsCommand;
export type MobileActionCommand = Extract<MobileCommand, { type: MobileActionType }>;
export type MobileStructuredCommand = Exclude<MobileCommand, MobileActionCommand>;
export type MobileCommandBatch = z.infer<typeof mobileCommandBatchSchema>;
export type MobileCommandOutcome = z.infer<typeof mobileCommandOutcomeSchema>;
export type MobileCommandTarget = z.infer<typeof mobileCommandTargetSchema>;
