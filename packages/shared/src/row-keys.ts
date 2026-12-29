import { z } from "zod";
import { t } from "./i18n/index.js";

/**
 * Keys of rows (WEB-12). The ID cell holds the number, which is what is sorted and compared; the key is written by the server
 * alone and travels beside the cells, in `keys`. See docs/TRACKER_CONTRACTS.md, "Row keys".
 */

const PROJECT_KEY = "[A-Z][A-Z0-9]{0,9}";

/** What a project gives its rows as prefix: 1 to 10 letters (A to Z) and digits, a letter first. Typed in any case. */
export const projectKeySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(new RegExp(`^${PROJECT_KEY}$`));

export const rowKeySchema = z
  .string()
  .regex(new RegExp(`^${PROJECT_KEY}-[1-9]\\d{0,15}$`))
  .refine((key) => Number.isSafeInteger(Number(key.slice(key.indexOf("-") + 1))));

/** A row's present keys by the id of the ID column. Only columns with `numberBy`; absent when there is none. */
export const rowKeysSchema = z.record(z.string().min(1).max(64), rowKeySchema);
export type RowKeys = z.infer<typeof rowKeysSchema>;

/**
 * The text people see for an ID cell, everywhere. A key is shown whatever the settings say: public pages have the key and
 * not `numberBy`. Without one, a column that numbers its rows by project shows the bare number, never a made-up key, and any
 * other column its number after its own prefix. A text is finished already: rollups list the texts of keys.
 */
export function rowKeyText(config: { prefix?: string; numberBy?: unknown }, value: unknown, key?: string): string {
  if (key) return key;
  if (typeof value === "string") return value;
  if (typeof value !== "number") return "";
  return config.prefix && !config.numberBy ? `${config.prefix}-${value}` : String(value);
}

/** A key to be read out: "WEB 12", where the hyphen would be spoken as "minus". Any other text as it is. */
export const spokenKey = (text: string): string => text.replace(/^([\p{L}\p{N}_ ]+)-(\d+)$/u, "$1 $2");

/**
 * Keys a new row is to have (WEB-7), by the id or the name of the ID column, for people with `full` on the whole database.
 * In a column that counts all its rows together, the number is enough. Not part of `createRowInput`: a device never sends one.
 */
export const wishedKeysInput = z.record(z.string().min(1).max(100), z.union([z.string().trim().min(1).max(100), z.number()]));

/**
 * Why a wished key can't be given: it isn't a key of that column, its prefix isn't the one of the row's project, the column
 * gives no keys for now, it was asked for twice, or it is used. "taken" never says by what.
 */
export type WishedKeyProblem = "format" | "project" | "paused" | "twice" | "taken";

/** Sent with the 409 `keys_refused`, in `problems`: all of them. Nothing was created. */
export interface RefusedKey {
  key: string;
  problem: WishedKeyProblem;
  /** The name of the ID column. */
  column: string;
  /** An import: the line of the file, as a spreadsheet counts it. */
  line?: number;
}

export const refusedKeySchema = z.object({
  key: z.string(),
  problem: z.enum(["taken", "twice", "project", "paused", "format"]),
  column: z.string(),
  line: z.number().int().positive().optional(),
}) satisfies z.ZodType<RefusedKey>;

/** `say`: another catalogue than the one of the page, for the iPad app, where each account has its language. */
export function keyProblemText({ key, problem, column }: RefusedKey, say: typeof t = t): string {
  switch (problem) {
    case "taken":
      return say("error.keyTaken", { key });
    case "twice":
      return say("error.keyTwice", { key });
    case "project":
      return say("error.keyProject", { key });
    case "paused":
      return say("numberPer.paused");
    case "format":
      return say("error.keyFormat", { key, name: column });
  }
}

/** What the keys of a CSV file would give, before it is imported. */
export interface KeyImportPreview {
  /** The ID columns the file has a column for. */
  columns: string[];
  /** Rows that bring a key, and rows that get the next number. */
  kept: number;
  without: number;
  problems: RefusedKey[];
}
export const keyImportPreviewSchema = z.object({
  columns: z.array(z.string()),
  kept: z.number().int().nonnegative(),
  without: z.number().int().nonnegative(),
  problems: z.array(refusedKeySchema),
}) satisfies z.ZodType<KeyImportPreview>;

/**
 * A text that has the form of a key, whatever column it may be of: a project key, or the prefix of a column that counts
 * all its rows together (TASK-12), then `-` and a number. In any case. Whether there is such an item only the server knows.
 */
export function parseItemKey(text: string): { key: string; prefix: string; number: string } | null {
  const found = /^([\p{L}\p{N}_]{1,20})-([1-9]\d{0,15})$/u.exec(text.trim().normalize("NFC"));
  if (!found) return null;
  const prefix = found[1]!.toUpperCase();
  const number = found[2]!;
  return { key: `${prefix}-${number}`, prefix, number };
}

/** An item that `GET /api/items/by-key/:key` found. */
export interface KeyMatch {
  id: string;
  databaseId: string;
  /** Null for somebody who may read the item and not the database. */
  databaseTitle: string | null;
  /** The space the item is in. */
  workspaceId: string;
  title: string;
  icon: string | null;
  /** The pages above the item that the reader may open, from the top down. */
  path: string[];
  /** The key that was asked for, as it is written. */
  key: string;
  /** What the item shows in that ID column today: another key if the one asked for is an old one. */
  shown: string;
  /** Whether the key asked for is the one the item has now. */
  current: boolean;
}

/** The answer of `GET /api/items/by-key/:key`, for a reader that checks what it gets. */
export const keyMatchesSchema = z.object({
  matches: z.array(
    z.object({
      id: z.string(),
      databaseId: z.string(),
      databaseTitle: z.string().nullable(),
      workspaceId: z.string(),
      title: z.string(),
      icon: z.string().nullable(),
      path: z.array(z.string()),
      key: z.string(),
      shown: z.string(),
      current: z.boolean(),
    }) satisfies z.ZodType<KeyMatch>,
  ),
});
