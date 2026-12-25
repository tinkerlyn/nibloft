import type { FastifyInstance } from "fastify";
import type { DbLike } from "../db/index.js";
import { captureInstanceBackup, verifyInstanceBackup } from "../instance-backup.js";
import { scopedBackupDataPlane, verifyScopedBackup, type ScopedBackupScope, type ScopedBackupVerification } from "../scoped-backup.js";
import { s3BackupDestinationStore, type BackupDestinationS3Settings, type BackupDestinationStore } from "./backup-destination-s3.js";
import type { BackupDestinationWebDavTransport } from "./backup-destination-webdav-transport.js";
import { webDavBackupDestinationStore, type BackupDestinationWebDavSettings } from "./backup-destination-webdav.js";
import { type BackupAccess, type MachineBackupDataPlane, type MachineBackupDestination } from "./backup-destinations.js";
import { instanceBackupDataPlane } from "./instance-backup-adapter.js";

type InstanceDrill = NonNullable<Parameters<typeof instanceBackupDataPlane>[1]["drill"]>;

export interface ScopedBackupDrillInput {
  scope: ScopedBackupScope;
  directory: string;
  verification: ScopedBackupVerification;
  assertAuthorized(): void;
}

type DestinationOptions = {
  name: string;
  generation: string;
  scratchRoot: string;
  /** Check current consent and the grant for this exact destination, key and operation using the supplied transaction. */
  canAccess(db: DbLike, access: BackupAccess): boolean;
};

type ScopedDrill = { drill?(input: ScopedBackupDrillInput): Promise<void> };

export type BackupDestinationBinding = DestinationOptions &
  (
    | ({ s3: BackupDestinationS3Settings; webdav?: never } & ({ kind: "instance"; drill?: InstanceDrill } | (ScopedBackupScope & ScopedDrill)))
    | ({ s3?: never; webdav: BackupDestinationWebDavSettings } & Extract<ScopedBackupScope, { kind: "team" }> & ScopedDrill)
  );

function sharesWebDavStorage(webdav: BackupDestinationWebDavSettings, s3: Pick<BackupDestinationS3Settings, "endpoint" | "accessKeyId" | "secretAccessKey">) {
  const host = new URL(s3.endpoint).hostname;
  return webdav.username === s3.accessKeyId || webdav.password === s3.secretAccessKey || host === new URL(webdav.endpoint).hostname || host === webdav.address;
}

function overlappingWebDav(a: BackupDestinationWebDavSettings, b: BackupDestinationWebDavSettings) {
  const first = new URL(a.endpoint);
  const second = new URL(b.endpoint);
  const left = first.pathname.toLowerCase();
  const right = second.pathname.toLowerCase();
  return (
    a.username === b.username ||
    a.password === b.password ||
    ((first.hostname === second.hostname || a.address === b.address) && (left.startsWith(right) || right.startsWith(left)))
  );
}

function bindInstance(app: FastifyInstance, scratchRoot: string, store: BackupDestinationStore, drill?: InstanceDrill): MachineBackupDataPlane<"instance"> {
  return {
    async capture(work) {
      const lease = await store.openStage(work.captureId, work.assertAuthorized);
      let verification;
      try {
        work.assertAuthorized();
        const captured = await captureInstanceBackup(app, scratchRoot);
        try {
          const directory = await lease.transfer(captured.directory);
          verification = await verifyInstanceBackup(directory, captured.verification);
          work.beforePublish();
          await lease.publish();
        } finally {
          await captured.dispose();
        }
      } finally {
        await lease.dispose();
      }
      work.assertAuthorized();
      return verification;
    },
    verifyRestore:
      drill && (!app.config.files || drill.openBucket)
        ? async (work) => {
            const adapter = instanceBackupDataPlane(app, {
              scratchRoot,
              drill,
              store: {
                async publish() {
                  throw new Error("Cannot publish from a backup restore drill");
                },
                open: (id) => store.open(id, work.assertAuthorized),
              },
            });
            await adapter.verifyRestore!(work);
            work.assertAuthorized();
          }
        : undefined,
  };
}

function bindScoped<K extends ScopedBackupScope["kind"]>(
  app: FastifyInstance,
  scope: Parameters<MachineBackupDataPlane<K>["capture"]>[0]["scope"],
  scratchRoot: string,
  store: BackupDestinationStore,
  drill?: (input: ScopedBackupDrillInput) => Promise<void>,
): MachineBackupDataPlane<K> {
  const source = { db: app.db, dataDir: app.config.dataDir, flushPendingStores: () => app.collab.flushPendingStores() };
  return {
    async capture(work) {
      const verification = await scopedBackupDataPlane<K>(source, scope, {
        scratchRoot,
        store: { openStage: (id) => store.openStage(id, work.assertAuthorized) },
      }).capture(work);
      work.assertAuthorized();
      return verification;
    },
    verifyRestore:
      drill &&
      (async (work) => {
        const { assertAuthorized } = work;
        const copy = await store.open(work.captureId, assertAuthorized);
        try {
          const verification = await verifyScopedBackup(copy.directory, scope, work.verification as ScopedBackupVerification);
          assertAuthorized();
          await drill({ scope: { ...scope }, directory: copy.directory, verification, assertAuthorized });
        } finally {
          await copy.dispose();
        }
        assertAuthorized();
      }),
  };
}

/** Supply as buildApp({ machineBackups: backupDestinationBindings(bindings) }). No destinations are registered implicitly. */
export function backupDestinationBindings(
  bindings: readonly BackupDestinationBinding[],
  options: { transport?: typeof fetch; webDavTransport?: BackupDestinationWebDavTransport } = {},
): (app: FastifyInstance) => readonly MachineBackupDestination[] {
  const targets = bindings.map((binding): BackupDestinationBinding =>
    binding.webdav === undefined ? { ...binding, s3: { ...binding.s3 } } : { ...binding, webdav: { ...binding.webdav } },
  );
  const { transport, webDavTransport } = options;
  // Points at the binding by its place in the list: names and storage settings stay out of messages.
  const isolationError = (index: number) =>
    new Error(`Backup destinations require separate storage namespaces and credentials: check destination ${index + 1}`);
  return (app) => {
    const seen: BackupDestinationS3Settings[] = [];
    const seenWebDav: BackupDestinationWebDavSettings[] = [];
    return targets.map((target, index): MachineBackupDestination => {
      const { name, generation, canAccess, scratchRoot } = target;
      const grant = (db: DbLike, access: BackupAccess) => {
        try {
          return canAccess(db, access) === true;
        } catch {
          return false;
        }
      };
      const base = { name, generation, canAccess: grant };
      if (target.webdav !== undefined) {
        const { webdav } = target;
        if (target.kind !== "team" || typeof target.id !== "string" || !target.id || target.s3 !== undefined) {
          throw new Error("Invalid WebDAV backup destination scope");
        }
        const store = webDavBackupDestinationStore({
          generation,
          scratchRoot,
          dataDir: app.config.dataDir,
          settings: webdav,
          transport: webDavTransport,
        });
        if (
          seenWebDav.some((other) => overlappingWebDav(webdav, other)) ||
          seen.some((other) => sharesWebDavStorage(webdav, other)) ||
          (app.config.files && sharesWebDavStorage(webdav, app.config.files))
        ) {
          throw isolationError(index);
        }
        seenWebDav.push(webdav);
        const scope = { kind: target.kind, id: target.id };
        return { ...base, ...scope, dataPlane: bindScoped<"team">(app, scope, scratchRoot, store, target.drill) };
      }
      const { s3 } = target;
      const store = s3BackupDestinationStore({ generation, scratchRoot, dataDir: app.config.dataDir, settings: s3, transport });
      if (
        s3.bucket === app.config.files?.bucket ||
        s3.accessKeyId === app.config.files?.accessKeyId ||
        s3.secretAccessKey === app.config.files?.secretAccessKey ||
        seen.some(
          (other) =>
            s3.accessKeyId === other.accessKeyId ||
            s3.secretAccessKey === other.secretAccessKey ||
            (s3.bucket === other.bucket && (s3.prefix.startsWith(other.prefix) || other.prefix.startsWith(s3.prefix))),
        ) ||
        seenWebDav.some((other) => sharesWebDavStorage(other, s3))
      ) {
        throw isolationError(index);
      }
      seen.push(s3);
      if (target.kind === "instance") {
        return { ...base, kind: target.kind, dataPlane: bindInstance(app, scratchRoot, store, target.drill) };
      }
      if (target.kind === "team") {
        const scope = { kind: target.kind, id: target.id };
        return { ...base, ...scope, dataPlane: bindScoped<"team">(app, scope, scratchRoot, store, target.drill) };
      }
      const scope = { kind: target.kind, id: target.id };
      return { ...base, ...scope, dataPlane: bindScoped<"account">(app, scope, scratchRoot, store, target.drill) };
    });
  };
}
