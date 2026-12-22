import { purgeInk } from "../ink/sync/cache";
import { documentEditHolds } from "../policy/document-access";
import { mobileIssuerSchema } from "../reuse/contracts";
import type { ReplicaFiles, SqlConnection, SqlDriver } from "./driver";
import { classify, ReplicaError } from "./errors";
import { accountLayout, child, originalHash, sidecars, stagingId } from "./layout";
import {
  assertIdentity,
  migrate,
  MigrationHistoryMismatch,
  replicaMigrations,
  StoredIdentityMismatch,
  validateMigrations,
  type AccountIdentity,
  type Migration,
} from "./migrations";
import {
  authoredStages,
  hasPendingRows,
  readReplicaImage,
  replicaReadProbe,
  salvage,
  validateSalvageSpec,
  type UnsentWorkRegistration,
  type QuarantineSalvage,
} from "./recovery";
import { prepareReplicaDeletion, reconcilePublications, Replica, shutdownReplica, walLimitBytes, type RestoreStatus } from "./replica";
import { Queue } from "./transaction";

type Layout = ReturnType<typeof accountLayout>;

export interface DeletionRecoveryIssue {
  readonly namespace: string;
  readonly error: unknown;
}

export interface ReplicaManagerOptions {
  readonly onPublicationCleanupError?: (error: unknown) => void;
}

type InstallMarker = { id: string; lost: boolean };

const connectionPragmas = `PRAGMA busy_timeout = 2500; PRAGMA synchronous = FULL; PRAGMA fullfsync = ON;
  PRAGMA checkpoint_fullfsync = ON; PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; PRAGMA temp_store = MEMORY`;

function canonicalIdentity(identity: AccountIdentity): AccountIdentity {
  const { canonicalOrigin, accountId, instanceId } = identity;
  if (
    !mobileIssuerSchema.safeParse(canonicalOrigin).success ||
    new URL(canonicalOrigin).origin !== canonicalOrigin ||
    !canonicalOrigin.startsWith("https://") ||
    new URL(canonicalOrigin).hostname.endsWith(".") ||
    !/^[a-f0-9]{32}$/.test(instanceId) ||
    typeof accountId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(accountId)
  ) {
    throw new TypeError("Expected the authenticated account ID, discovery instance ID and canonical HTTPS origin.");
  }
  return { canonicalOrigin, instanceId, accountId };
}

function identityKey(identity: AccountIdentity): string {
  return JSON.stringify([identity.canonicalOrigin, identity.instanceId, identity.accountId]);
}

function rootLayout(root: string) {
  return { accounts: child(root, "accounts"), tombstones: child(root, "tombstones"), quarantine: child(root, "quarantine"), probes: child(root, "probes") };
}

export class ReplicaManager {
  #rootQueue = new Queue();
  #namespaceQueues = new Map<string, Queue>();
  #work = new Map<string, UnsentWorkRegistration>();
  #deletionChecks = 0;
  #open = new Map<string, { store: Replica; release: () => Promise<void>; identity: string }>();
  #initialized?: ReturnType<typeof rootLayout>;

  constructor(
    private readonly driver: SqlDriver,
    private readonly files: ReplicaFiles,
    private readonly migrations: readonly Migration[] = replicaMigrations,
    private readonly options: ReplicaManagerOptions = {},
  ) {
    validateMigrations(migrations);
  }

  /** Register once at feature startup, before creating feature-owned pending work. */
  registerUnsentWork(registration: UnsentWorkRegistration): void {
    if (this.#deletionChecks) throw new ReplicaError("busy", "Retry unsent-work registration after the active deletion check.");
    if (!/^[a-z0-9_-]+$/i.test(registration.owner) || this.#work.has(registration.owner) || !registration.salvage.length) {
      throw new TypeError("Expected one unsent-work registration per feature with at least one salvage table.");
    }
    const salvageTables = registration.salvage.map((spec) => {
      validateSalvageSpec(spec);
      return { ...spec, columns: spec.columns?.slice() };
    });
    this.#work.set(registration.owner, { ...registration, salvage: salvageTables });
  }

  #operation<T>(queue: Queue, operation: () => Promise<T>): Promise<T> {
    return queue.add(async () => {
      try {
        return await operation();
      } catch (error) {
        throw classify(error);
      }
    });
  }

  #withKey<T>(key: string, operation: () => Promise<T>): Promise<T> {
    let queue = this.#namespaceQueues.get(key);
    if (!queue) {
      queue = new Queue();
      this.#namespaceQueues.set(key, queue);
    }
    return this.#operation(queue, operation);
  }

  async #namespace<T>(identity: AccountIdentity, operation: (roots: ReturnType<typeof rootLayout>, key: string) => Promise<T>): Promise<T> {
    const roots = await this.#roots();
    const key = await this.#key(identity);
    return this.#withKey(key, () => operation(roots, key));
  }

  async #file<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      throw classify(error, true);
    }
  }

  async #key(identity: AccountIdentity): Promise<string> {
    const key = await this.files.sha256(identityKey(identity));
    if (!originalHash.test(key)) throw new Error("Invalid replica namespace digest.");
    return key;
  }

  async #roots() {
    if (this.#initialized) return this.#initialized;
    return this.#operation(this.#rootQueue, () =>
      this.#file(async () => {
        if (this.#initialized) return this.#initialized;
        const root = await this.files.root();
        const roots = rootLayout(root);
        await this.files.mkdir(root, false);
        await this.files.mkdir(roots.accounts, false);
        await this.files.mkdir(roots.tombstones, false);
        await this.files.mkdir(roots.quarantine, false);
        await this.files.mkdir(roots.probes, true);
        this.#initialized = roots;
        return roots;
      }),
    );
  }

  #deletionRecovery?: Promise<readonly DeletionRecoveryIssue[]>;

  /** Resume outstanding deletions independently. Re-run on app resume to retry failures. */
  initialize(): Promise<readonly DeletionRecoveryIssue[]> {
    if (!this.#deletionRecovery) {
      this.#deletionRecovery = this.#roots()
        .then(async (roots) => {
          const keys = await this.#file(() => this.files.list(roots.tombstones));
          const results = await Promise.all(
            keys
              .filter((key) => originalHash.test(key))
              .map(async (key) => {
                try {
                  await this.#file(async () => {
                    const release = await this.files.lease(child(roots.accounts, key));
                    try {
                      if (await this.files.exists(child(roots.tombstones, key))) await this.#removeNamespace(roots, key);
                    } finally {
                      await release();
                    }
                  });
                  return null;
                } catch (error) {
                  return { namespace: key, error };
                }
              }),
          );
          return results.filter((result): result is DeletionRecoveryIssue => result !== null);
        })
        .finally(() => {
          this.#deletionRecovery = undefined;
        });
    }
    return this.#deletionRecovery;
  }

  async #writeOnce(path: string, value: string, probes: string, excluded: boolean): Promise<string> {
    if (await this.files.exists(path)) {
      await this.files.protect(path, excluded);
      return this.files.readText(path);
    }
    const temporary = child(probes, `marker-${this.files.randomId()}`);
    try {
      await this.files.writeText(temporary, value, true);
      // Apply the final backup value before publishing by no-replace rename.
      await this.files.protect(temporary, excluded);
      await this.files.sync(temporary);
      try {
        await this.files.move(temporary, path);
      } catch (error) {
        if (!(await this.files.exists(path))) throw error;
        // A competing runtime may have installed the marker, or the rename
        // may have succeeded before a directory flush failed. Confirm durability.
        await this.files.sync(path);
        await this.files.sync(path.slice(0, path.lastIndexOf("/")));
      }
      await this.files.protect(path, excluded);
      await this.files.sync(path);
      return await this.files.readText(path);
    } finally {
      await this.files.remove(temporary);
    }
  }

  async #replaceMarker(path: string, value: string, directory: string, excluded: boolean): Promise<void> {
    const temporary = child(directory, `marker-${this.files.randomId()}`);
    try {
      await this.files.writeText(temporary, value, excluded);
      await this.files.replace(temporary, path);
    } finally {
      await this.files.remove(temporary);
    }
  }

  #installId(roots: ReturnType<typeof rootLayout>): Promise<InstallMarker> {
    return this.#operation(this.#rootQueue, () =>
      this.#file(async () => {
        const path = child(await this.files.root(), "install-id");
        const parse = (value: string): InstallMarker | undefined => {
          if (stagingId.test(value)) return { id: value, lost: false };
          if (value.startsWith("lost:") && stagingId.test(value.slice(5))) return { id: value.slice(5), lost: true };
          return undefined;
        };
        if (!(await this.files.exists(path))) await this.#writeOnce(path, this.files.randomId(), roots.probes, true);
        const read = async () => {
          try {
            return parse(await this.files.readText(path));
          } catch (error) {
            const fault = classify(error);
            if (fault instanceof ReplicaError && (fault.code === "disk-full" || fault.code === "busy")) throw fault;
            return undefined;
          }
        };
        const usable = await read();
        if (usable) return usable;
        // Serialize replacement with other runtimes and preserve the reason until
        // each existing replica has acknowledged the new ID.
        const release = await this.files.lease(path);
        try {
          const repaired = await read();
          if (repaired) return repaired;
          const id = this.files.randomId();
          await this.#replaceMarker(path, `lost:${id}`, roots.probes, true);
          return { id, lost: true };
        } finally {
          await release();
        }
      }),
    );
  }

  async #verifyStoredTuple(db: SqlConnection, identity: AccountIdentity) {
    try {
      await assertIdentity(db, identity);
    } catch (error) {
      const fault = classify(error);
      // A damaged or uninitialized image can lack readable metadata. In that
      // case an exact derived directory name is the independent identity proof.
      if (fault instanceof MigrationHistoryMismatch || (fault instanceof ReplicaError && fault.code === "corrupt")) return;
      throw fault;
    }
  }

  async #checkIdentity(layout: Layout, identity: AccountIdentity, roots: ReturnType<typeof rootLayout>, key: string) {
    await this.#file(async () => {
      if (!layout.directory.endsWith("/" + key)) throw new ReplicaError("identity-mismatch", "The replica directory does not match the account.");
      const tuple = identityKey(identity);
      let stored: string | undefined;
      if (await this.files.exists(layout.identity)) {
        try {
          stored = await this.files.readText(layout.identity);
        } catch (error) {
          const fault = classify(error);
          if (fault instanceof ReplicaError && (fault.code === "disk-full" || fault.code === "busy")) throw fault;
        }
      }
      if (stored === tuple) return;
      if (await this.files.exists(layout.database)) {
        try {
          await readReplicaImage(this.files, this.driver, layout.directory, roots.probes, (image) => this.#verifyStoredTuple(image, identity));
        } catch (error) {
          const fault = classify(error);
          if (!(fault instanceof ReplicaError && fault.code === "corrupt")) throw fault;
        }
      }
      await this.files.mkdir(layout.directory, false);
      await this.#replaceMarker(layout.identity, tuple, layout.directory, false);
    });
  }

  async #parkMisplaced(roots: ReturnType<typeof rootLayout>, directory: string, key: string, error: StoredIdentityMismatch): Promise<void> {
    let actual: AccountIdentity;
    try {
      actual = canonicalIdentity(error.storedIdentity);
    } catch {
      throw error;
    }
    const actualKey = await this.#key(actual);
    // A genuine collision cannot safely select either account at this key.
    if (actualKey === key) throw error;
    const target = child(roots.quarantine, actualKey);
    await this.#file(async () => {
      const release = await this.files.lease(child(roots.accounts, actualKey));
      try {
        await this.files.move(directory, target);
      } finally {
        await release();
      }
    });
  }

  async #removeNamespace(roots: ReturnType<typeof rootLayout>, key: string) {
    await this.files.remove(child(roots.accounts, key));
    await this.files.remove(child(roots.quarantine, key));
    await this.files.remove(child(roots.probes, key));
    await this.files.remove(replicaReadProbe(roots.probes, key));
    await this.files.remove(child(roots.tombstones, key));
  }

  async #verifyDatabaseFiles(layout: Layout) {
    await this.files.protect(layout.database, false);
    for (const name of sidecars) {
      const path = child(layout.directory, name);
      if (await this.files.exists(path)) await this.files.protect(path, false);
    }
  }

  async #connect(
    layout: Layout,
    identity: AccountIdentity,
    install: InstallMarker,
    quarantine: string,
  ): Promise<[SqlConnection, SqlConnection, RestoreStatus]> {
    let writer: SqlConnection | undefined;
    let reader: SqlConnection | undefined;
    try {
      const dbExists = await this.#file(() => this.files.exists(layout.database));
      const initialized = await this.#file(() => this.files.exists(layout.initialized));
      if (!dbExists) {
        for (const name of sidecars) {
          if (await this.#file(() => this.files.exists(child(layout.directory, name)))) {
            throw new ReplicaError("corrupt", "The replica database is missing while a journal still exists.");
          }
        }
        if (initialized) throw new ReplicaError("corrupt", "The initialized replica database is missing.");
      }

      const version = dbExists ? await this.driver.version(layout.directory) : 0;
      if (version > this.migrations.length) {
        throw new ReplicaError("update-app", "Update the app to open this replica.");
      }
      if (!Number.isSafeInteger(version) || version < 0 || (version === 0 && initialized)) {
        throw new ReplicaError("corrupt", "The initialized replica has an invalid schema version.");
      }

      await this.#file(async () => {
        await this.files.mkdir(layout.directory, false);
        if (!dbExists) await this.files.create(layout.database, false);
        await this.#verifyDatabaseFiles(layout);
      });
      writer = await this.driver.open(layout.directory);
      const integrity = await writer.all("PRAGMA quick_check(1)");
      if (integrity.length !== 1 || Object.values(integrity[0] ?? {})[0] !== "ok") {
        const diagnosis = String(Object.values(integrity[0] ?? {})[0] ?? "");
        const transient = classify(new Error(diagnosis));
        if (transient instanceof ReplicaError && transient.code !== "corrupt") throw transient;
        throw new ReplicaError("corrupt", "SQLite detected damage in the replica.");
      }
      if (version === 0 && (await writer.all("SELECT name FROM sqlite_schema LIMIT 1")).length) {
        throw new ReplicaError("corrupt", "The replica has tables without a schema history.");
      }
      if (version > 0) await assertIdentity(writer, identity);

      const [journal] = await writer.all("PRAGMA journal_mode = WAL");
      if (journal?.journal_mode !== "wal") throw new ReplicaError("inaccessible", "SQLite could not enable WAL for the replica.");
      await writer.exec(`${connectionPragmas}; PRAGMA wal_autocheckpoint = 1000; PRAGMA journal_size_limit = ${walLimitBytes}`);
      // Materialize the WAL and SHM under the explicitly protected directory,
      // and read back their attributes before any feature data is written.
      await writer.exec("BEGIN IMMEDIATE");
      await writer.exec("ROLLBACK");
      await this.#file(() => this.#verifyDatabaseFiles(layout));

      await migrate(writer, version, identity, install.id, this.migrations, (value) => this.files.sha256(value));
      await this.#file(async () => {
        await this.files.mkdir(layout.originals, false);
        await this.files.mkdir(layout.authored, false);
        await this.files.mkdir(layout.staging, true);
        await this.files.mkdir(layout.caches, true);
        if (!initialized) await this.files.create(layout.initialized, false);
      });
      reader = await this.driver.open(layout.directory);
      await reader.exec(`${connectionPragmas}; PRAGMA wal_autocheckpoint = 0; PRAGMA journal_size_limit = ${walLimitBytes}; PRAGMA query_only = ON`);
      const [metadata] = await reader.all<{ install_id: string }>("SELECT install_id FROM replica_metadata WHERE singleton = 1");
      const restoredFromBackup = metadata?.install_id !== install.id;
      return [writer, reader, { restoredFromBackup, installMarkerLost: restoredFromBackup && install.lost }];
    } catch (error) {
      await reader?.close();
      await writer?.close();
      const failure = classify(error);
      if (failure instanceof MigrationHistoryMismatch || (failure instanceof ReplicaError && failure.code === "corrupt")) {
        try {
          await this.#file(() => this.files.move(layout.directory, quarantine));
        } catch (quarantineError) {
          throw new ReplicaError(failure.code, "The replica could not be moved to quarantine.", new AggregateError([failure, quarantineError]));
        }
        throw new ReplicaError(failure.code, "The replica was moved to quarantine for recovery.", failure);
      }
      throw failure;
    }
  }

  async open(rawIdentity: AccountIdentity): Promise<Replica> {
    return this.#openAccount(canonicalIdentity(rawIdentity), false);
  }

  /** Move the exact quarantined namespace back and try the normal integrity gate. */
  async retryQuarantined(rawIdentity: AccountIdentity): Promise<Replica> {
    return this.#openAccount(canonicalIdentity(rawIdentity), true);
  }

  #openAccount(identity: AccountIdentity, retry: boolean): Promise<Replica> {
    return this.#namespace(identity, async (roots, key) => {
      const current = this.#open.get(key);
      if (current) {
        this.#assertOpenIdentity(identity, current.identity);
        return current.store;
      }

      const directory = child(roots.accounts, key);
      const release = await this.#file(() => this.files.lease(directory));
      try {
        const quarantine = child(roots.quarantine, key);
        await this.#file(async () => {
          if (await this.files.exists(child(roots.tombstones, key))) await this.#removeNamespace(roots, key);
          if (!(await this.files.exists(quarantine))) return;
          if (await this.files.exists(directory)) {
            if (retry) throw new ReplicaError("corrupt", "Close and resolve the active replica before retrying its quarantine.");
            return;
          }
          if (!retry) throw new ReplicaError("corrupt", "The replica is in quarantine and requires recovery.");
          await this.files.move(quarantine, directory);
        });
        const layout = accountLayout(directory);
        await this.#file(() => this.files.remove(replicaReadProbe(roots.probes, key)));
        const install = await this.#installId(roots);
        const connect = async () => {
          await this.#checkIdentity(layout, identity, roots, key);
          return this.#connect(layout, identity, install, quarantine);
        };
        let connections;
        try {
          connections = await connect();
        } catch (error) {
          if (!(error instanceof StoredIdentityMismatch)) throw error;
          await this.#parkMisplaced(roots, directory, key, error);
          connections = await connect();
        }
        const [writer, reader, restoreStatus] = connections;
        const store = new Replica(
          writer,
          reader,
          this.files,
          layout,
          () =>
            this.#withKey(key, async () => {
              if (this.#open.get(key)?.store !== store) return;
              await store[shutdownReplica]();
              this.#open.delete(key);
              await release();
            }),
          restoreStatus,
          install.id,
        );
        // An offline restore may never reach catalog reconciliation. Fence
        // backed-up journals and discard their derived mirrors before admission.
        if (restoreStatus.restoredFromBackup) {
          try {
            await store.write((tx) => purgeInk(tx));
          } catch (error) {
            await store[shutdownReplica]();
            throw error;
          }
        }
        try {
          await store[reconcilePublications]();
        } catch (error) {
          try {
            this.options.onPublicationCleanupError?.(error);
          } catch {
            // Diagnostics do not control admission to the durable replica.
          }
        }
        // A process killed after a write that deleted text, before its log scrub, left the log as it was: pay the scrub
        // before anything reads. A failure leaves it owed, for the next try.
        await store.scrubLog().catch(() => undefined);
        this.#open.set(key, { store, release, identity: identityKey(identity) });
        return store;
      } catch (error) {
        await release();
        throw error;
      }
    });
  }

  /** Read recoverable authored data from a private image of the quarantined DB. */
  async salvageQuarantined(rawIdentity: AccountIdentity): Promise<QuarantineSalvage> {
    const identity = canonicalIdentity(rawIdentity);
    return this.#namespace(identity, async (roots, key) => {
      const release = await this.#file(() => this.files.lease(child(roots.accounts, key)));
      try {
        const layout = accountLayout(child(roots.quarantine, key));
        if (!(await this.#file(() => this.files.exists(layout.directory)))) {
          throw new ReplicaError("identity-mismatch", "No quarantined replica matches the account.");
        }
        return await salvage(this.files, this.driver, layout, roots.probes, [...this.#work.values()], (image) => this.#verifyStoredTuple(image, identity));
      } finally {
        await release();
      }
    });
  }

  #assertOpenIdentity(identity: AccountIdentity, expected: string) {
    if (identityKey(identity) !== expected) {
      throw new ReplicaError("identity-mismatch", "The open replica belongs to a different account.");
    }
  }

  async #checkUnsent(layout: Layout, roots: ReturnType<typeof rootLayout>, db?: SqlConnection): Promise<void> {
    const pending = () => new ReplicaError("pending-work", "Export unsent work or explicitly discard it before deleting this replica.");
    try {
      for await (const _stage of authoredStages(this.files, layout)) throw pending();
      const version = !db && (await this.files.exists(layout.database)) ? await this.driver.version(layout.directory) : undefined;
      if (version !== undefined && version > this.migrations.length) throw pending();
      const checks = [...this.#work.values()];
      const older = version !== undefined && version < this.migrations.length;
      if (
        db
          ? await hasPendingRows(db, checks)
          : (await this.files.exists(layout.database)) &&
            (await readReplicaImage(this.files, this.driver, layout.directory, roots.probes, (image) => hasPendingRows(image, checks, older)))
      ) {
        throw pending();
      }
      if (!db && !(await this.files.exists(layout.database)) && (await this.files.exists(layout.initialized))) throw pending();
    } catch (error) {
      const fault = classify(error);
      if (
        fault instanceof ReplicaError &&
        (fault.code === "pending-work" || fault.code === "busy" || fault.code === "inaccessible" || fault.code === "disk-full")
      ) {
        throw fault;
      }
      throw new ReplicaError("pending-work", "Unsent work could not be checked. Salvage it or explicitly discard it before deleting this replica.", error);
    }
  }

  /** A misplaced replica may have been parked alongside a live account.
   * An export of the live snapshot cannot account for that image. */
  async hasQuarantine(identity: AccountIdentity): Promise<boolean> {
    return this.#namespace(canonicalIdentity(identity), (roots, key) => this.#file(() => this.files.exists(child(roots.quarantine, key))));
  }

  /** Recovery may finish an export only if every other feature is clear. */
  async hasOtherUnsentWork(replica: Replica, ...owners: string[]): Promise<boolean> {
    const checks = [...this.#work.values()].filter((entry) => !owners.includes(entry.owner));
    return replica.readSnapshot(function* (tx) {
      for (const check of checks) {
        if ((yield* tx.all(check.query)).length) return true;
      }
      return false;
    });
  }

  async #checkDocumentHolds(layout: Layout, roots: ReturnType<typeof rootLayout>, db?: SqlConnection) {
    const pending = () => new ReplicaError("pending-work", "Document edits are locked until their access is verified.");
    const check = async (image: SqlConnection) => {
      if ((await image.all("SELECT 1 FROM sqlite_schema WHERE name = ?", [documentEditHolds])).length &&
        (await image.all(`SELECT 1 FROM ${documentEditHolds} LIMIT 1`)).length) throw pending();
    };
    try {
      if (db) await check(db);
      else if (await this.files.exists(layout.database)) await readReplicaImage(this.files, this.driver, layout.directory, roots.probes, check);
      else if (await this.files.exists(layout.initialized)) throw pending();
    } catch (error) {
      const fault = classify(error);
      if (!(fault instanceof ReplicaError) || fault.code !== "corrupt") throw fault;
      throw pending();
    }
  }

  /**
   * Refuses to delete unsent work unless the caller explicitly authorizes discard, and locked work even then. Only
   * `eraseLocked` removes locked work too: it is asked once everything else is checked, right before the deletion
   * becomes durable, and must read the server's recorded confirmation that this account was permanently deleted.
   */
  async delete(
    rawIdentity: AccountIdentity,
    { discardUnsent = false, eraseLocked }: { discardUnsent?: boolean; eraseLocked?: () => Promise<boolean> } = {},
  ): Promise<void> {
    const identity = canonicalIdentity(rawIdentity);
    return this.#namespace(identity, async (roots, key) => {
      const current = this.#open.get(key);
      if (current) this.#assertOpenIdentity(identity, current.identity);
      const active = accountLayout(child(roots.accounts, key));
      const quarantine = accountLayout(child(roots.quarantine, key));
      const tombstone = child(roots.tombstones, key);
      const release = current?.release ?? (await this.#file(() => this.files.lease(active.directory)));
      try {
        const authorize = async (reader?: SqlConnection) => {
          if (await this.#file(() => this.files.exists(tombstone))) return;
          this.#deletionChecks++;
          try {
            for (const layout of [active, quarantine]) {
              if (!(await this.#file(() => this.files.exists(layout.directory)))) continue;
              try {
                await this.#checkIdentity(layout, identity, roots, key);
              } catch (error) {
                if (!(error instanceof StoredIdentityMismatch)) throw error;
                await this.#parkMisplaced(roots, layout.directory, key, error);
                continue;
              }
              if (eraseLocked) continue;
              const image = layout === active ? reader : undefined;
              if (discardUnsent) await this.#checkDocumentHolds(layout, roots, image);
              else await this.#checkUnsent(layout, roots, image);
            }
            if (eraseLocked && !(await eraseLocked())) {
              throw new ReplicaError("pending-work", "Locked work stays until the server's deletion of this account is confirmed.");
            }
            await this.#file(() => this.files.mkdir(tombstone, false));
          } finally {
            this.#deletionChecks--;
          }
        };
        if (current) {
          await current.store[prepareReplicaDeletion](authorize);
          this.#open.delete(key);
        } else {
          await authorize();
        }
        await this.#file(() => this.#removeNamespace(roots, key));
      } finally {
        if (!current || !this.#open.has(key)) await release();
      }
    });
  }
}
