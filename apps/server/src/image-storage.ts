import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db, DbLike } from "./db/index.js";
import { customIcons, instanceSettings, users } from "./db/schema.js";
import { getInstanceSettings } from "./settings.js";
import { assertLocalStorageGrowth } from "./storage-quota.js";

type Directory = "avatars" | "icons" | "branding";
type ExistingImage = { file: string; bytes: number | null };
type Upload = { file: string; data: Buffer; accountId: string | null };
type Change<T> = { previous?: ExistingImage; publish: () => T };

function safeFile(dir: string, name: string): string | undefined {
  if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) return undefined;
  return path.join(dir, name);
}

function sizeOnDisk(dir: string, name: string): number {
  const file = safeFile(dir, name);
  const stat = file && fs.lstatSync(file, { throwIfNoEntry: false });
  return stat && stat.isFile() ? stat.size : 0;
}

function isReferenced(tx: DbLike, directory: Directory, file: string): boolean {
  if (directory === "avatars") return !!tx.select({ id: users.id }).from(users).where(eq(users.avatar, file)).get();
  if (directory === "icons") return !!tx.select({ id: customIcons.id }).from(customIcons).where(eq(customIcons.file, file)).get();
  return getInstanceSettings(tx).logo === file;
}

function unlink(file: string, onError: (error: unknown) => void) {
  try {
    fs.unlinkSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onError(error);
  }
}

/** Hold the quota check, bounded file write, and publication under the same immediate SQLite write lock. */
export function changeLocalImage<T>(
  db: Db,
  dataDir: string,
  directory: Directory,
  upload: Upload | null,
  prepare: (tx: DbLike) => Change<T>,
  onCleanupError: (error: unknown) => void,
): T {
  const dir = path.join(dataDir, directory);
  let created: string | undefined;
  let result: { previous?: ExistingImage; value: T };
  try {
    result = db.transaction(
      (tx) => {
        const { previous, publish } = prepare(tx);
        if (upload) {
          const { file, data, accountId } = upload;
          const target = safeFile(dir, file);
          if (!target) throw new Error("Invalid image file name");
          const oldSize = previous?.bytes ?? (previous ? sizeOnDisk(dir, previous.file) : 0);
          if (data.length > oldSize) assertLocalStorageGrowth(tx, accountId, data.length - (previous?.bytes ?? 0));
          fs.mkdirSync(dir, { recursive: true });
          const fd = fs.openSync(target, "wx");
          created = target;
          try {
            fs.writeFileSync(fd, data);
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
        }
        return { previous, value: publish() };
      },
      { behavior: "immediate" },
    );
  } catch (error) {
    if (created) unlink(created, onCleanupError);
    throw error;
  }
  // Keep the previous image intact until SQLite has committed. Remove only the superseded reference.
  const file = result.previous?.file;
  const previous = file && safeFile(dir, file);
  if (file && previous && previous !== created) {
    try {
      db.transaction(
        (tx) => {
          if (!isReferenced(tx, directory, file)) unlink(previous, onCleanupError);
        },
        { behavior: "immediate" },
      );
    } catch (error) {
      onCleanupError(error);
    }
  }
  return result.value;
}

const BATCH_SIZE = 128;
const RECOUNT_MS = 24 * 60 * 60 * 1000;

/** Backfill legacy rows and correct drift from local restores or missing files. Customer files are untouched. */
export async function recountLocalImages(db: Db, dataDir: string, onFileError: (error: unknown) => void): Promise<number> {
  let changed = 0;
  function size(directory: Directory, file: string, previous: number | null) {
    try {
      return sizeOnDisk(path.join(dataDir, directory), file);
    } catch (error) {
      onFileError(error);
      return previous;
    }
  }

  for (const directory of ["avatars", "icons"] as const) {
    let after: string | null = null;
    for (;;) {
      const batch = db.transaction(
        (tx) => {
          const rows =
            directory === "avatars"
              ? tx.all<{ id: string; file: string; bytes: number | null }>(sql`SELECT id, avatar AS file, avatar_bytes AS bytes FROM users
            WHERE ${after === null ? sql`1` : sql`id > ${after}`} AND avatar IS NOT NULL ORDER BY id LIMIT ${BATCH_SIZE}`)
              : tx.all<{ id: string; file: string; bytes: number | null }>(sql`SELECT id, file, bytes FROM custom_icons
            WHERE ${after === null ? sql`1` : sql`id > ${after}`} ORDER BY id LIMIT ${BATCH_SIZE}`);
          for (const row of rows) {
            const bytes = size(directory, row.file, row.bytes);
            if (bytes === row.bytes) continue;
            if (directory === "avatars") tx.update(users).set({ avatarBytes: bytes }).where(eq(users.id, row.id)).run();
            else tx.update(customIcons).set({ bytes }).where(eq(customIcons.id, row.id)).run();
            changed++;
          }
          return rows;
        },
        { behavior: "immediate" },
      );
      if (batch.length < BATCH_SIZE) break;
      after = batch.at(-1)!.id;
      await setImmediate();
    }
  }
  db.transaction(
    (tx) => {
      const { logo } = getInstanceSettings(tx);
      if (!logo) return;
      const { logoBytes } = tx.select({ logoBytes: instanceSettings.logoBytes }).from(instanceSettings).where(eq(instanceSettings.id, "default")).get()!;
      const bytes = size("branding", logo, logoBytes);
      if (bytes === logoBytes) return;
      tx.update(instanceSettings).set({ logoBytes: bytes }).where(eq(instanceSettings.id, "default")).run();
      changed++;
    },
    { behavior: "immediate" },
  );
  return changed;
}

export function registerImageStorageRecount(app: FastifyInstance): void {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  const run = async () => {
    const changed = await recountLocalImages(app.db, app.config.dataDir, (err) => app.log.warn({ err }, "Could not measure a local image"));
    if (changed) app.log.info({ changed }, "Reconciled local image storage usage");
  };
  app.addHook("onReady", async () => {
    await run();
    timer = setInterval(() => {
      running ??= run()
        .catch((err) => app.log.warn({ err }, "Could not reconcile local image storage usage"))
        .finally(() => {
          running = undefined;
        });
    }, RECOUNT_MS).unref();
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await running;
  });
}
