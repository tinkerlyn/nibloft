import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import type { S3Settings } from "../src/s3.js";

type StartOptions = Omit<Parameters<typeof buildApp>[0], "db" | "config"> & { files?: S3Settings | null };

/**
 * One test's server, on its own database file in its own folder. Migrating the file and copying it for a backup each write
 * hundreds of pages, which can take seconds on a busy disk. Do each in a beforeEach hook of its own, outside the test's time limit.
 */
export class DiskInstance {
  app: FastifyInstance | undefined;
  readonly dataDir: string;
  readonly file: string;
  private db: Db | undefined;
  private disposed = false;
  private last: Promise<unknown> = Promise.resolve();

  private constructor(readonly root: string) {
    this.dataDir = path.join(root, "source");
    this.file = path.join(this.dataDir, "nibloft.db");
  }

  /** Migrated from scratch, as the server does it: a copied file would repeat its instance ID. */
  static async prepare(prefix: string) {
    const instance = new DiskInstance(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
    try {
      instance.db = openDb(instance.file);
      return instance;
    } catch (error) {
      await instance.dispose();
      throw error;
    }
  }

  /** Builds the app on the prepared database, or opens the file again after `stop`. */
  start({ files = null, ...options }: StartOptions = {}) {
    return this.next(async () => {
      if (this.disposed) throw new Error("This test's instance is already disposed");
      this.db ??= openDb(this.file);
      const config = loadConfig({
        APP_URL: "http://localhost:3000",
        APP_SECRET: "disk-instance-test-fixture",
        DATA_DIR: this.dataDir,
        DEMO_PAGE: "false",
        UPDATE_CHECK: "false",
      });
      return (this.app = await buildApp({ ...options, db: this.db, config: { ...config, files } }));
    });
  }

  /** Closes the app and its database, and keeps the files. */
  stop() {
    return this.next(() => this.close());
  }

  /** Closes everything and removes the folder. A test that ran out of time may still be starting an app: that one is closed too. */
  dispose() {
    this.disposed = true;
    return this.next(async () => {
      try {
        await this.close();
      } finally {
        await fs.rm(this.root, { force: true, recursive: true });
      }
    });
  }

  private async close() {
    const { app, db } = this;
    this.app = this.db = undefined;
    try {
      await app?.close();
    } finally {
      db?.$client.close();
    }
  }

  /** One step at a time, so that the folder is never removed under a server that is starting or stopping. */
  private next<T>(step: () => Promise<T>): Promise<T> {
    const result = this.last.then(step);
    this.last = result.catch(() => {});
    return result;
  }
}
