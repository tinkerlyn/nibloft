import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { MobileCatalogClock } from "@nibloft/shared";
import { z } from "zod";
import type { Db } from "../../db/index.js";
import { giveUpOutsideDeliveries } from "../../event-handlers.js";
import { personalSequence } from "../personal/generation.js";

const sequence = z.string().regex(/^(0|[1-9]\d{0,18})$/);
const checkpointSchema = z.looseObject({
  incarnation: z.string().regex(/^[a-f0-9]{32}$/),
  seq: sequence,
  documentSeq: sequence.optional(),
  annotationSeq: sequence.optional(),
  personal: sequence.optional(),
});

export interface CatalogClock extends MobileCatalogClock {
  floor: string;
}

export const catalogClockQuery = "SELECT incarnation, seq, floor FROM mobile_catalog_clock";
export const documentClockQuery = "SELECT CAST(seq AS TEXT) AS seq FROM mobile_document_clock WHERE id = 1";
const annotationClockQuery = "SELECT CAST(seq AS TEXT) AS seq FROM mobile_annotation_clock WHERE id = 1";

const additionalCounters = ["documentSeq", "annotationSeq", "personal"] as const;
type Counter = "seq" | (typeof additionalCounters)[number];
const observers = new WeakMap<Database.Database, (watermark: MobileCatalogClock, counter: Counter) => void>();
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

function writeCheckpoint(file: string, watermark: z.infer<typeof checkpointSchema>) {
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
  const documentClock = sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'mobile_document_clock'").get()
    ? sqlite.prepare<[], { seq: string }>(documentClockQuery)
    : undefined;
  const annotationClock = sqlite.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'mobile_annotation_clock'").get()
    ? sqlite.prepare<[], { seq: string }>(annotationClockQuery)
    : undefined;
  const currentClocks = () => ({
    ...clock.get()!,
    documentSeq: documentClock?.get()?.seq,
    annotationSeq: annotationClock?.get()?.seq,
    personal: personalSequence(sqlite),
  });
  type Checkpoint = z.infer<typeof checkpointSchema>;
  const save = (next: Checkpoint): Checkpoint => {
    for (const key of additionalCounters) if (next[key] === "0") delete next[key];
    if (file) writeCheckpoint(file, next);
    return next;
  };
  let checkpoint = sqlite
    .transaction(() => {
      const previous = file ? readCheckpoint(file) : null;
      const { floor: _floor, ...current } = currentClocks();
      const seen = file && sqlite.prepare("SELECT mobile_checkpoint_seen FROM sync_instance WHERE id = 1").pluck().get();
      if (previous === "unreadable") console.warn("Mobile generation sidecar is unreadable. Rotating the sync incarnation and rewriting the checkpoint.");
      const rollback =
        previous === "unreadable" ||
        (previous === null && !!seen) ||
        (previous !== null &&
          (previous.incarnation !== current.incarnation ||
            BigInt(previous.seq) > BigInt(current.seq) ||
            additionalCounters.some((key) => current[key] !== undefined && BigInt(previous[key] ?? "0") > BigInt(current[key]))));
      const { changes } = sqlite
        .prepare("UPDATE sync_instance SET incarnation = ?, rotated_at = ?, rotate_on_start = 0 WHERE id = 1 AND (rotate_on_start = 1 OR ? = 1)")
        .run(randomBytes(16).toString("hex"), Date.now(), Number(rollback || process.env.NIBLOFT_ROTATE_SYNC_INCARNATION === "1"));
      if (file && !seen) sqlite.prepare("UPDATE sync_instance SET mobile_checkpoint_seen = 1 WHERE id = 1").run();
      // The database is an earlier one than was served last: a restored backup.
      if (changes) giveUpOutsideDeliveries(sqlite);
      if (changes) return save({ ...current, incarnation: clock.get()!.incarnation });
      if (previous && previous !== "unreadable") {
        if (previous.seq === current.seq && additionalCounters.every((key) => current[key] === undefined || (previous[key] ?? "0") === current[key])) {
          return previous;
        }
        return save({
          ...previous,
          ...current,
          documentSeq: current.documentSeq ?? previous.documentSeq,
          annotationSeq: current.annotationSeq ?? previous.annotationSeq,
          personal: current.personal ?? previous.personal,
        });
      }
      return save(current);
    })
    .immediate();
  if (!file) return;

  // Serialize publishers sharing the SQLite file. Another connection may already have published a higher mark.
  const covers = (checkpoint: Checkpoint, next: MobileCatalogClock, counter: Counter) =>
    checkpoint.incarnation === next.incarnation && BigInt(checkpoint[counter] ?? "0") >= BigInt(next.seq);
  const advance = sqlite.transaction((next: MobileCatalogClock, counter: Counter) => {
    const { floor: _floor, ...current } = currentClocks();
    if (!covers(current, next, counter)) {
      throw new Error("Cannot publish a mobile watermark from an obsolete database.");
    }
    const previous = readCheckpoint(file);
    if (previous && previous !== "unreadable" && covers(previous, next, counter)) return previous;
    try {
      const base = previous && previous !== "unreadable" && previous.incarnation === next.incarnation ? previous : current;
      return save({ ...base, [counter]: next.seq });
    } catch (error) {
      throw new CatalogCheckpointUnavailable(error);
    }
  });
  let warnedPublication = false;
  const observe = (next: MobileCatalogClock, counter: Counter) => {
    if (covers(checkpoint, next, counter)) return;
    try {
      checkpoint = advance.immediate(next, counter);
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

export function observeMobileWatermark(db: Db, watermark: MobileCatalogClock, personal?: string): void {
  const observe = observers.get(db.$client);
  observe?.(watermark, "seq");
  if (personal !== undefined) observe?.({ incarnation: watermark.incarnation, seq: personal }, "personal");
}

export function observeMobileDocumentWatermark(db: Db, watermark: MobileCatalogClock): void {
  observers.get(db.$client)?.(watermark, "documentSeq");
}

export function observeMobileAnnotationWatermark(db: Db, incarnation: string): void {
  const observe = observers.get(db.$client);
  if (!observe) return;
  const { seq } = db.$client.prepare<[], { seq: string }>(annotationClockQuery).get()!;
  observe({ incarnation, seq }, "annotationSeq");
}

/** Set on the exported copy so even a restore onto a new machine rotates before opening requests. */
export function markMobileBackupForRestore(db: Database.Database): void {
  db.prepare("UPDATE sync_instance SET rotate_on_start = 1 WHERE id = 1").run();
}
