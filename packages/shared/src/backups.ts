import { z } from "zod";

/** Where scheduled backups go: a folder of the server (a NAS share mounted in it), or a WebDAV folder (Nextcloud…). */
export const backupDestinationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("folder"), path: z.string().trim().min(1).max(1000) }),
  z.object({
    type: z.literal("webdav"),
    url: z.string().trim().url().max(2000),
    username: z.string().trim().min(1).max(200),
    /** Left out: the saved one is kept for the same folder and user, see `backupPasswordFate`. */
    password: z.string().max(500).optional(),
  }),
]);
export type BackupDestination = z.infer<typeof backupDestinationSchema>;

/** The full backup (database and files), made every day or every week at a time of day, keeping the last copies. */
export const backupScheduleInput = z.object({
  enabled: z.boolean().default(true),
  frequency: z.enum(["daily", "weekly"]),
  /** weekly: 0 = Sunday … 6 = Saturday. */
  weekday: z.number().int().min(0).max(6).default(1),
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .default("03:00"),
  timeZone: z.string().min(1).max(64),
  destination: backupDestinationSchema,
  /** How many copies are kept there; older ones are deleted. */
  keep: z.number().int().min(1).max(365).default(7),
});
export type BackupScheduleInput = z.infer<typeof backupScheduleInput>;

export interface BackupSchedule extends Omit<BackupScheduleInput, "destination"> {
  /** The WebDAV password is never sent back. */
  destination: Exclude<BackupDestination, { type: "webdav" }> | (Omit<Extract<BackupDestination, { type: "webdav" }>, "password"> & { hasPassword: boolean });
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  /** The name of the last copy made, and its size in bytes. */
  lastName: string | null;
  lastSize: number | null;
}

/** The WebDAV folder's address as copies are put in it: with a slash at the end. */
export const webdavFolderUrl = (url: string) => (url.endsWith("/") ? url : `${url}/`);

/** The same address however it is written (letter case of the host, default port, slash at the end). */
function sameWebdavFolder(a: string, b: string) {
  try {
    return new URL(webdavFolderUrl(a)).href === new URL(webdavFolderUrl(b)).href;
  } catch {
    // Being typed: not an address yet.
    return false;
  }
}

/**
 * What saving `next` over `saved` does with the WebDAV password. The saved one is kept only for the exact folder and
 * user it was given for, so that it is never sent to another server, in clear or as another user.
 * "changed" and "missing": the save is refused until the password is given, because the saved one is for another folder
 * or user, or because there is none. "none": a folder of the server, which has no password.
 */
export function backupPasswordFate(
  saved: BackupSchedule["destination"] | undefined,
  next: BackupDestination,
): "given" | "kept" | "changed" | "missing" | "none" {
  if (next.type === "folder") return "none";
  if (next.password) return "given";
  if (saved?.type !== "webdav" || !saved.hasPassword) return "missing";
  return saved.username === next.username && sameWebdavFolder(saved.url, next.url) ? "kept" : "changed";
}
