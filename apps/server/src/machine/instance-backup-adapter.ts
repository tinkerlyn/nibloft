import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  captureInstanceBackup,
  verifyInstanceBackup,
  withIsolatedInstanceRestore,
  type InstanceBackupVerification,
  type IsolatedInstanceRestore,
  type OpenRestoreBucket,
} from "../instance-backup.js";
import type { MachineBackupDataPlane } from "./backup-destinations.js";

/** A private store bound to one destination generation. IDs name immutable, create-only artifacts. */
export interface InstanceBackupStore {
  publish(captureId: string, directory: string): Promise<void>;
  open(captureId: string): Promise<{ directory: string; dispose(): Promise<void> }>;
}

export function instanceBackupDataPlane(
  app: FastifyInstance,
  options: {
    scratchRoot: string;
    store: InstanceBackupStore;
    drill?: {
      openBucket?: OpenRestoreBucket;
      check(restore: IsolatedInstanceRestore): Promise<void>;
    };
  },
): MachineBackupDataPlane<"instance"> {
  const { scratchRoot, store, drill } = options;

  async function privateScratch() {
    const root = await fs.realpath(scratchRoot);
    const live = await fs.realpath(app.config.dataDir);
    const relative = path.relative(live, root);
    if (!relative || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))) {
      throw new Error("Machine backup scratch must be outside the live data directory");
    }
    const stat = await fs.stat(root);
    if (!stat.isDirectory() || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) {
      throw new Error("Machine backup scratch must be private");
    }
    return root;
  }

  return {
    async capture({ captureId, assertAuthorized, beforePublish }) {
      const root = await privateScratch();
      assertAuthorized();
      const captured = await captureInstanceBackup(app, root);
      try {
        beforePublish();
        await store.publish(captureId, captured.directory);
        assertAuthorized();
        const stored = await store.open(captureId);
        try {
          return await verifyInstanceBackup(stored.directory, captured.verification);
        } finally {
          await stored.dispose();
        }
      } finally {
        await captured.dispose();
      }
    },
    verifyRestore:
      drill && (!app.config.files || drill.openBucket)
        ? async ({ captureId, assertAuthorized, verification }) => {
            const root = await privateScratch();
            assertAuthorized();
            const stored = await store.open(captureId);
            try {
              // The verification record was written by this adapter for this exact destination generation.
              await withIsolatedInstanceRestore(
                stored.directory,
                verification as InstanceBackupVerification,
                {
                  scratchRoot: root,
                  openBucket:
                    drill.openBucket &&
                    ((prefix) => {
                      assertAuthorized();
                      return drill.openBucket!(prefix);
                    }),
                },
                async (restore) => {
                  assertAuthorized();
                  await drill.check(restore);
                },
              );
            } finally {
              await stored.dispose();
            }
          }
        : undefined,
  };
}
