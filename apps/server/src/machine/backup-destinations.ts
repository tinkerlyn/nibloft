import { z } from "zod";
import type { DbLike } from "../db/index.js";

type BackupScopes = {
  instance: { kind: "instance" };
  team: { kind: "team"; id: string };
  account: { kind: "account"; id: string };
};

export type BackupKind = keyof BackupScopes;
export type BackupScope = BackupScopes[BackupKind];
export type BackupOperation = "capture" | "verify_restore";
export const destinationName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const backupId = z.uuid();

export interface BackupAccess {
  keyId: string;
  issuedBy: string;
  operation: BackupOperation;
}

interface BackupWork {
  captureId: string;
  assertAuthorized(): void;
}

type CaptureWork = BackupWork & { beforePublish(): void };
type RestoreWork = BackupWork & { verification: unknown };

/** A data plane may operate only on its typed scope and the destination it was bound to. */
export interface MachineBackupDataPlane<K extends BackupKind> {
  /** Call beforePublish immediately before create-only publication and return evidence after verifying the stored copy. */
  capture(work: CaptureWork & { scope: BackupScopes[K] }): Promise<unknown>;
  /** Verify in disposable isolation and resolve only after teardown. */
  verifyRestore?(work: RestoreWork & { scope: BackupScopes[K] }): Promise<void>;
}

type Destination<K extends BackupKind> = BackupScopes[K] & {
  name: string;
  generation: string;
  /** Synchronous, local check of the destination grant and any consent. Evaluated again before effects. */
  canAccess(db: DbLike, access: BackupAccess): boolean;
  dataPlane?: MachineBackupDataPlane<K>;
};

export type MachineBackupDestination = { [K in BackupKind]: Destination<K> }[BackupKind];

function bind<K extends BackupKind>(destination: Destination<K>, scope: BackupScopes[K]) {
  const { name, generation, canAccess, dataPlane } = destination;
  const capture = dataPlane?.capture.bind(dataPlane);
  const verifyRestore = dataPlane?.verifyRestore?.bind(dataPlane);
  return {
    scope,
    name,
    generation,
    canAccess,
    capture: capture && ((work: CaptureWork) => capture({ ...work, scope: { ...scope } })),
    verifyRestore: verifyRestore && ((work: RestoreWork) => verifyRestore({ ...work, scope: { ...scope } })),
  };
}

export const backupScopeId = (scope: BackupScope): string => (scope.kind === "instance" ? "" : scope.id);

export function backupDestinations(configured: readonly MachineBackupDestination[]) {
  const entries = new Map<string, ReturnType<typeof bind>>();
  const key = (scope: BackupScope, name: string) => JSON.stringify([scope.kind, backupScopeId(scope), name]);
  for (const destination of configured) {
    const { kind, name, generation } = destination;
    if (!destinationName.safeParse(name).success || !backupId.safeParse(generation).success || (kind !== "instance" && !destination.id)) {
      throw new Error("Invalid machine backup destination configuration");
    }
    const bound =
      kind === "instance"
        ? bind(destination, { kind })
        : kind === "team"
          ? bind(destination, { kind, id: destination.id })
          : bind(destination, { kind, id: destination.id });
    const targetKey = key(bound.scope, name);
    if (entries.has(targetKey)) throw new Error("Duplicate machine backup destination configuration");
    entries.set(targetKey, bound);
  }
  return (scope: BackupScope, name: string) => entries.get(key(scope, name));
}

export type BackupDestinationLookup = ReturnType<typeof backupDestinations>;

/** The destinations for the life of the server, or a function that gives the ones that count now, asked at every use. */
export type MachineBackupSource = readonly MachineBackupDestination[] | (() => BackupDestinationLookup);
