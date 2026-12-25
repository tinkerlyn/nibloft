import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { constants, copyFile, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Binding, ReplicaFiles, Row, SqlConnection, SqlDriver } from "../../src/storage/driver";
import { databaseName } from "../../src/storage/layout";

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function sync(path: string) {
  const handles = await open(path, "r");
  try {
    await handles.sync();
  } finally {
    await handles.close();
  }
}

const leases = new Map<string, symbol>();

/** Lets a test stand between a replica and its database, to break a statement or a commit (`document/edit/disk-fault.ts`). */
export const between: { wrap?: (connection: SqlConnection) => SqlConnection } = {};

export const nodeSql: SqlDriver = {
  async open(directory) {
    const db = new DatabaseSync(join(directory, databaseName));
    const connection: SqlConnection = {
      async exec(sql) {
        db.exec(sql);
      },
      async commitGuarded(check) {
        check();
        db.exec("COMMIT");
      },
      async all<T extends Row>(sql: string, args: readonly Binding[] = []) {
        return db.prepare(sql).all(...args) as T[];
      },
      async run(sql, args = []) {
        const { changes, lastInsertRowid } = db.prepare(sql).run(...args);
        return { changes: Number(changes), lastInsertRowId: Number(lastInsertRowid) };
      },
      async inTransaction() {
        return db.isTransaction;
      },
      async close() {
        db.close();
      },
    };
    return between.wrap?.(connection) ?? connection;
  },
  async version(directory) {
    const scratch = await mkdtemp(join(tmpdir(), "nibloft-schema-"));
    try {
      for (const name of [databaseName, databaseName + "-wal"]) {
        const path = join(directory, name);
        if (await exists(path)) await copyFile(path, join(scratch, name), constants.COPYFILE_FICLONE);
      }
      const db = new DatabaseSync(join(scratch, databaseName), { readOnly: true });
      try {
        return Number(db.prepare("PRAGMA user_version").get()?.user_version);
      } finally {
        db.close();
      }
    } finally {
      await removeTestTempDir(scratch);
    }
  },
};

export function nodeFiles(root: string): ReplicaFiles & { invalidate(): void } {
  const owner = Symbol("runtime");
  let valid = true;
  return {
    invalidate() {
      valid = false;
      for (const [path, holder] of leases) if (holder === owner) leases.delete(path);
    },
    root: async () => root,
    mkdir: async (path) => {
      await mkdir(path, { recursive: true, mode: 0o700 });
    },
    exists,
    list: readdir,
    async remove(path) {
      await rm(path, { recursive: true, force: true });
    },
    async replace(from, to) {
      await rename(from, to);
      await sync(dirname(to));
      await sync(dirname(from));
    },
    async move(from, to) {
      if (await exists(to)) throw new Error("Destination exists");
      await rename(from, to);
      await sync(dirname(to));
      await sync(dirname(from));
    },
    async copy(from, to) {
      await copyFile(from, to, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      await sync(to);
      await sync(dirname(to));
    },
    readText: (path) => readFile(path, "utf8"),
    async writeText(path, value) {
      await writeFile(path, value, { flag: "wx", mode: 0o600 });
      await sync(path);
      await sync(dirname(path));
    },
    async protect(path) {
      await lstat(path);
    },
    async create(path) {
      const file = await open(path, "wx", 0o600);
      await file.close();
      await sync(dirname(path));
    },
    size: async (path) => (await lstat(path)).size,
    modifiedAt: async (path) => (await lstat(path)).mtimeMs,
  async fingerprint(path) {
    const info = await lstat(path, { bigint: true });
    if (!info.isFile()) throw new Error("Expected a regular original");
    return { size: Number(info.size), modified: String(info.mtimeNs), changed: String(info.ctimeNs), inode: `${info.dev}:${info.ino}` };
  },
    async append(path, bytes) {
      const handle = await open(path, "r+");
      try {
        const { size } = await handle.stat();
        let offset = 0;
        while (offset < bytes.byteLength) {
          const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, size + offset);
          offset += bytesWritten;
        }
      } finally {
        await handle.close();
      }
    },
    async digest(path) {
      const digest = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(path)) {
        const bytes = chunk as Buffer;
        digest.update(bytes);
        size += bytes.length;
      }
      return { hash: digest.digest("hex"), size };
    },
    sync,
    async lease(path) {
      if (!valid || leases.has(path)) throw new Error("REPLICA_INACCESSIBLE: the replica is already open.");
      leases.set(path, owner);
      return async () => {
        if (leases.get(path) === owner) leases.delete(path);
      };
    },
    sha256: async (value) => createHash("sha256").update(value).digest("hex"),
    randomId: () => randomUUID().replace(/-/g, ""),
  };
}
