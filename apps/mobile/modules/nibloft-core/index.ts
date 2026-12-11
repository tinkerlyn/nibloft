import { requireNativeModule } from "expo";

export const nibloftCore = requireNativeModule<{
  replicaRoot(): Promise<string>;
  replicaMkdir(path: string, excluded: boolean): Promise<void>;
  replicaExists(path: string): Promise<boolean>;
  replicaList(path: string): Promise<string[]>;
  replicaRemove(path: string): Promise<void>;
  replicaReplace(from: string, to: string): Promise<void>;
  replicaMove(from: string, to: string): Promise<void>;
  replicaProtect(path: string, excluded: boolean): Promise<void>;
  replicaCreate(path: string, excluded: boolean): Promise<void>;
  replicaSize(path: string): Promise<number>;
  replicaFingerprint(path: string): Promise<{ size: number; modified: string; changed: string; inode: string }>;
  replicaAppend(path: string, data: Uint8Array): Promise<void>;
  replicaDigest(path: string): Promise<{ hash: string; size: number }>;
  replicaSync(path: string): Promise<void>;
  replicaCopy(from: string, to: string, excluded: boolean): Promise<void>;
  replicaReadText(path: string): Promise<string>;
  replicaWriteText(path: string, value: string, excluded: boolean): Promise<void>;
  replicaLease(path: string): Promise<void>;
  replicaRelease(path: string): Promise<void>;
  replicaVersion(directory: string): Promise<number>;
  checkReplicaLeaseReload(): boolean;
  replicaCrashMode(): "crash" | "recover" | null;
  ping(): string;
  smokeRequested(): boolean;
  checkFileProtection(): Promise<{
    requestedClass: string;
    reportedClass: string | null;
    contentsMatch: boolean;
  }>;
  copyAccountSecret(value: string): Promise<void>;
  resizeSmokeWindow(expanded: boolean): Promise<void>;
  writeSmokeResult(json: string): Promise<void>;
}>("NibloftCore");
