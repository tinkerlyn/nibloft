import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { MobileCatalogClock } from "@nibloft/shared";
import { z } from "zod";
import type { Db } from "../../db/index.js";

const checkpointSchema = z.looseObject({ incarnation: z.string().regex(/^[a-f0-9]{32}$/), seq: z.string().regex(/^(0|[1-9]\d{0,18})$/) });

export interface CatalogClock extends MobileCatalogClock {
  floor: string;
}

export const catalogClockQuery = "SELECT incarnation, seq, floor FROM mobile_catalog_clock";

const observers = new WeakMap<Database.Database, (watermark: MobileCatalogClock) => void>();
let warnedDirectorySync = false;

class SidecarDirectoryError extends Error {
  constructor(file: string) {
    super(`Mobile generation checkpoint path is a directory: ${file}`);
  }
}

export class CatalogCheckpointUnavailable extends Error {
  constructor(cause: unknown) {
    super("Could not publish the catalog checkpoint.", { cause });
  }
}

function readCheckpoint(file: string) {
  try {
    if (fs.statSync(file).isDirectory()) throw new SidecarDirectoryError(file);
    return checkpointSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    if (error instanceof SidecarDirectoryError) throw error;
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
}

function syncDirectory(directory: string) {
  if (process.platform === "win32") return;
  try {
    const fd = fs.openSync(directory, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (error) {
    if (!warnedDirectorySync) {
      warnedDirectorySync = true;
      console.warn(`Could not sync the mobile generation sidecar directory: ${(error as Error).message}`);
    }
  }
}

function writeCheckpoint(file: string, watermark: MobileCatalogClock) {
  const temp = `${file}.${randomBytes(8).toString("hex")}.part`;
  try {
    fs.writeFileSync(temp, JSON.stringify(watermark), { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(temp, file);
    syncDirectory(path.dirname(file));
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

/** The sidecar stays outside the database file and the backup ZIP. An exported backup also carries a rotate-on-start flag. */
export function startMobileGeneration(sqlite: Database.Database, dbFile: string) {
  const file = dbFile === ":memory:" ? null : `${dbFile}.mobile-generation`;
  const clock = sqlite.prepare<[], CatalogClock>(catalogClockQuery);
  type Checkpoint = z.infer<typeof checkpointSchema>;
  const save = ({ incarnation, seq }: MobileCatalogClock, previous?: Checkpoint) => {
    const next = { ...(previous?.incarnation === incarnation ? previous : {}), incarnation, seq };
    if (file) writeCheckpoint(file, next);
    return next;
  };
  let checkpoint = sqlite
    .transaction(() => {
      const previous = file ? readCheckpoint(file) : null;
      const current = clock.get()!;
      const seen = file && sqlite.prepare("SELECT mobile_checkpoint_seen FROM sync_instance WHERE id = 1").pluck().get();
      if (previous === "unreadable") console.warn("Mobile generation sidecar is unreadable. Rotating the sync incarnation and rewriting the checkpoint.");
      const rollback =
        previous === "unreadable" ||
        (previous === null && !!seen) ||
        (previous !== null && (previous.incarnation !== current.incarnation || BigInt(previous.seq) > BigInt(current.seq)));
      const { changes } = sqlite
        .prepare("UPDATE sync_instance SET incarnation = ?, rotated_at = ?, rotate_on_start = 0 WHERE id = 1 AND (rotate_on_start = 1 OR ? = 1)")
        .run(randomBytes(16).toString("hex"), Date.now(), Number(rollback || process.env.NIBLOFT_ROTATE_SYNC_INCARNATION === "1"));
      if (file && !seen) sqlite.prepare("UPDATE sync_instance SET mobile_checkpoint_seen = 1 WHERE id = 1").run();
      if (!changes && previous !== "unreadable" && previous?.incarnation === current.incarnation && previous.seq === current.seq) return previous;
      return save(changes ? clock.get()! : current, previous && previous !== "unreadable" ? previous : undefined);
    })
    .immediate();
  if (!file) return;

  // Serialize publishers sharing the SQLite file. Another connection may already have published a higher mark.
  const advance = sqlite.transaction((next: MobileCatalogClock) => {
    const current = clock.get()!;
    if (current.incarnation !== next.incarnation || BigInt(current.seq) < BigInt(next.seq)) {
      throw new Error("Cannot publish a catalog watermark from an obsolete database.");
    }
    const previous = readCheckpoint(file);
    if (previous !== "unreadable" && previous?.incarnation === next.incarnation && BigInt(previous.seq) >= BigInt(next.seq)) return previous;
    try {
      return save(next, previous && previous !== "unreadable" ? previous : undefined);
    } catch (error) {
      throw new CatalogCheckpointUnavailable(error);
    }
  });
  let warnedPublication = false;
  const observe = (next: MobileCatalogClock) => {
    if (checkpoint.incarnation === next.incarnation && BigInt(checkpoint.seq) >= BigInt(next.seq)) return;
    try {
      checkpoint = advance.immediate(next);
      warnedPublication = false;
    } catch (error) {
      if (error instanceof CatalogCheckpointUnavailable && !warnedPublication) {
        warnedPublication = true;
        console.warn(`Could not publish the mobile generation sidecar at ${file}: ${String(error.cause)}`);
      }
      throw error;
    }
  };
  observers.set(sqlite, observe);
}

export function observeMobileWatermark(db: Db, watermark: MobileCatalogClock): void {
  observers.get(db.$client)?.(watermark);
}

/** Set on the exported copy so even a restore onto a new machine rotates before opening requests. */
export function markMobileBackupForRestore(db: Database.Database): void {
  db.prepare("UPDATE sync_instance SET rotate_on_start = 1 WHERE id = 1").run();
}
