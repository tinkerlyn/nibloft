import { createHash } from "node:crypto";
import { constants, lstatSync, type BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { Db } from "./db/index.js";
import { fileStore, keepFiles, S3Store } from "./files.js";
import { assertDigest, readBucketObject, readDiskFile, requireDirectoryIfPresent } from "./instance-backup-files.js";
import type { MachineBackupDataPlane } from "./machine/backup-destinations.js";
import { hasPdfHeader, PDF_HEADER_WINDOW } from "./pdf.js";
import {
  maxScopedManifestBytes,
  scopedArchiveName,
  scopedBackupManifestSchema,
  scopedBackupScopeSchema,
  scopedManifestName,
  scopeDefinitions,
  type ScopedBackupManifest,
} from "./scoped-backup-format.js";
import { maxScopedProjectionBytes, planWorkspaceArchives, writeWorkspaceArchive } from "./scoped-backup-interchange.js";
import { scopedSourceStamp, scopedWorkspaces, ScopedBackupError, type ScopedBackupLimitation, type ScopedBackupScope } from "./scoped-backup-source.js";

export { ScopedBackupError } from "./scoped-backup-source.js";
export type { ScopedBackupScope } from "./scoped-backup-source.js";

const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");

export interface ScopedBackupVerification {
  version: 1 | 2;
  /** The spaces the scope covered. Missing from version 1, where an account's capture held its Home space only. */
  scopeDefinition?: string;
  manifestBytes: number;
  manifestSha256: string;
  archiveCount: number;
  pageCount: number;
  attachmentCount: number;
  limitations: readonly string[];
}

function verification(manifest: ScopedBackupManifest, bytes: Buffer): ScopedBackupVerification {
  const archives = manifest.workspaces.flatMap(({ archives }) => archives);
  return {
    version: manifest.version,
    ...(manifest.version === 2 && { scopeDefinition: manifest.scopeDefinition }),
    manifestBytes: bytes.length,
    manifestSha256: hash(bytes),
    archiveCount: archives.length,
    pageCount: archives.reduce((total, entry) => total + entry.pages, 0),
    attachmentCount: archives.reduce((total, entry) => total + entry.attachments, 0),
    limitations: manifest.limitations,
  };
}

const sameScope = (a: ScopedBackupScope, b: ScopedBackupScope) => a.kind === b.kind && a.id === b.id;

/** Verify a retrieved private archive against the trusted job record. This proves bytes and scope, separately from import. */
export async function verifyScopedBackup(directory: string, scope: ScopedBackupScope, expected: ScopedBackupVerification): Promise<ScopedBackupVerification> {
  try {
    const manifestFile = path.join(directory, scopedManifestName);
    const file = await fs.open(manifestFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let bytes: Buffer;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size !== expected.manifestBytes || stat.size > maxScopedManifestBytes) throw new Error();
      const contents = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < contents.length) {
        const { bytesRead } = await file.read(contents, offset, contents.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw new Error();
      bytes = contents.subarray(0, stat.size);
    } finally {
      await file.close();
    }
    if (hash(bytes) !== expected.manifestSha256) throw new Error();
    const manifest = scopedBackupManifestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (!sameScope(manifest.scope, scope)) throw new Error();
    const actual = verification(manifest, bytes);
    if (
      actual.version !== expected.version ||
      actual.scopeDefinition !== expected.scopeDefinition ||
      actual.archiveCount !== expected.archiveCount ||
      actual.pageCount !== expected.pageCount ||
      actual.attachmentCount !== expected.attachmentCount ||
      JSON.stringify(actual.limitations) !== JSON.stringify(expected.limitations)
    )
      throw new Error();
    const archives = manifest.workspaces.flatMap(({ archives }) => archives);
    const names = new Set([scopedManifestName, ...archives.map(({ name }) => name)]);
    const members = await fs.readdir(directory);
    if (names.size !== archives.length + 1 || members.length !== names.size || members.some((name) => !names.has(name))) throw new Error();
    for (const archive of archives) {
      const member = path.join(directory, archive.name);
      const stat = await fs.lstat(member, { bigint: true });
      if (!stat.isFile() || stat.size !== BigInt(archive.bytes)) throw new Error();
      assertDigest(await readDiskFile(member, undefined, stat), archive);
    }
    return actual;
  } catch {
    throw new ScopedBackupError("integrity_failed");
  }
}

export interface ScopedBackupSource {
  db: Db;
  dataDir: string;
  flushPendingStores(): void | Promise<void>;
}

export interface ScopedBackupWork {
  scope: ScopedBackupScope;
  /** Trusted machine worker checks its lease, exact key permissions, incarnation and destination grant. Throws on failure. */
  assertAuthorized(): void;
}

export interface CapturedScopedBackup {
  directory: string;
  verification: ScopedBackupVerification;
  /** Call after transfer and immediately before making any stored archive visible. */
  assertPublishable(): void;
  dispose(): Promise<void>;
}

async function scratchDirectory(dataDir: string, scratchRoot: string) {
  try {
    const root = await fs.realpath(scratchRoot);
    const data = await fs.realpath(dataDir);
    const relative = path.relative(data, root);
    const stat = await fs.stat(root);
    if (
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`)) ||
      !stat.isDirectory() ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    )
      throw new Error();
    return { data, staging: await fs.mkdtemp(path.join(root, "nibloft-scoped-")) };
  } catch {
    throw new ScopedBackupError("archive_unavailable");
  }
}

export async function captureScopedBackup(
  source: ScopedBackupSource,
  boundScope: ScopedBackupScope,
  scratchRoot: string,
  work: ScopedBackupWork,
): Promise<CapturedScopedBackup> {
  const checked = scopedBackupScopeSchema.safeParse(boundScope);
  if (!checked.success || !sameScope(checked.data, work.scope)) throw new ScopedBackupError("scope_not_allowed");
  const scope = checked.data;
  const { db, dataDir } = source;
  const authorize = () => work.assertAuthorized();
  authorize();
  // Refuse the scope before flushing and check again inside the snapshot after the flush yields.
  db.transaction((tx) => scopedWorkspaces(tx, scope));
  const { data, staging } = await scratchDirectory(dataDir, scratchRoot);
  let disposed = false;
  const dispose = async () => {
    disposed = true;
    await fs.rm(staging, { recursive: true, force: true });
  };
  const directory = path.join(staging, "archive");
  let release: (() => void) | undefined;
  try {
    try {
      await source.flushPendingStores();
    } catch {
      throw new ScopedBackupError("archive_unavailable");
    }
    authorize();
    const store = fileStore(dataDir);
    const capturedAt = new Date().toISOString();
    const limitations = new Set<ScopedBackupLimitation>(["content_only"]);
    const observed = new Map<string, BigIntStats>();
    const snapshot = db.transaction((tx) => {
      const selection = scopedWorkspaces(tx, scope);
      const stamp = scopedSourceStamp(tx, db.$client, selection);
      let projectedBytes = 0;
      const charge = (bytes: number) => {
        projectedBytes += bytes;
        if (projectedBytes > maxScopedProjectionBytes) throw new ScopedBackupError("unsupported_content");
      };
      const workspaces = selection.map(({ space }) => ({
        id: space.id,
        name: space.name,
        kind: space.kind,
        archives: planWorkspaceArchives(tx, space.id, capturedAt, (code) => limitations.add(code), charge),
      }));
      const files = workspaces.flatMap(({ archives }) => archives.flatMap((archive) => archive.files));
      if (store.kind === "folder" && files.length) {
        requireDirectoryIfPresent(path.join(data, "uploads"));
        for (const { id } of files) {
          const stat = lstatSync(path.join(data, "uploads", id), { bigint: true, throwIfNoEntry: false });
          if (!stat?.isFile()) throw new ScopedBackupError("archive_unavailable");
          observed.set(id, stat);
        }
      }
      return { stamp, workspaces, files };
    });
    release = keepFiles(snapshot.files.map(({ id }) => id));
    const assertPublishable = () => {
      if (disposed) throw new ScopedBackupError("archive_unavailable");
      authorize();
      const current = db.transaction((tx) => scopedSourceStamp(tx, db.$client, scopedWorkspaces(tx, scope)));
      if (current !== snapshot.stamp) throw new ScopedBackupError("source_changed");
    };
    await fs.mkdir(directory, { mode: 0o700 });
    const staged = new Map<string, { path: string; sha256: string }>();
    for (const file of snapshot.files) {
      authorize();
      const target = path.join(staging, `asset-${file.id}`);
      const expected = { bytes: file.size, sha256: file.sha256 };
      try {
        const result =
          store instanceof S3Store
            ? await readBucketObject(store.client, file.id, expected, target)
            : await readDiskFile(path.join(data, "uploads", file.id), target, observed.get(file.id));
        assertDigest(result, expected);
        if (file.primary) {
          const handle = await fs.open(target, "r");
          try {
            const { bytesRead, buffer } = await handle.read(Buffer.alloc(PDF_HEADER_WINDOW), 0, PDF_HEADER_WINDOW, 0);
            if (!hasPdfHeader(buffer.subarray(0, bytesRead))) throw new Error();
          } finally {
            await handle.close();
          }
        }
        staged.set(file.id, { path: target, sha256: result.sha256 });
      } catch {
        throw new ScopedBackupError("archive_unavailable");
      }
    }
    release();
    release = undefined;
    assertPublishable();
    const workspaces: Extract<ScopedBackupManifest, { version: 2 }>["workspaces"] = [];
    for (const [index, workspace] of snapshot.workspaces.entries()) {
      const archives: ScopedBackupManifest["workspaces"][number]["archives"] = [];
      for (const plan of workspace.archives) {
        authorize();
        const name = scopedArchiveName(index + 1, plan.format);
        const file = path.join(directory, name);
        await writeWorkspaceArchive(plan, staged, file);
        archives.push({ name, format: plan.format, pages: plan.pages, attachments: plan.files.length, ...(await readDiskFile(file)) });
      }
      workspaces.push({ id: workspace.id, name: workspace.name, kind: workspace.kind, archives });
    }
    const manifest = scopedBackupManifestSchema.parse({
      format: "nibloft-scoped-backup",
      version: 2,
      scope,
      scopeDefinition: scopeDefinitions[scope.kind],
      capturedAt,
      limitations: [...limitations].sort(),
      workspaces,
    });
    const bytes = Buffer.from(JSON.stringify(manifest));
    if (bytes.length > maxScopedManifestBytes) throw new ScopedBackupError("unsupported_content");
    await fs.writeFile(path.join(directory, scopedManifestName), bytes, { flag: "wx", mode: 0o600 });
    assertPublishable();
    return { directory, verification: verification(manifest, bytes), assertPublishable, dispose };
  } catch (error) {
    await dispose();
    throw error;
  } finally {
    release?.();
  }
}

/** The trusted destination owns transfer, unpublished staging and an immutable create-only promotion. */
export interface ScopedBackupArchiveStore {
  openStage(captureId: string): Promise<{
    /** Transfer into private staging and return a readback directory materialized from the destination. */
    transfer(directory: string): Promise<string>;
    publish(): Promise<void>;
    dispose(): Promise<void>;
  }>;
}

/** Adapter for a single configured account or team destination. No HTTP transport or credentials are needed here. */
export function scopedBackupDataPlane<K extends ScopedBackupScope["kind"]>(
  source: ScopedBackupSource,
  scope: Parameters<MachineBackupDataPlane<K>["capture"]>[0]["scope"],
  options: { scratchRoot: string; store: ScopedBackupArchiveStore },
): MachineBackupDataPlane<K> {
  const boundScope = { ...scope };
  return {
    async capture(work) {
      const captured = await captureScopedBackup(source, boundScope, options.scratchRoot, work);
      try {
        captured.assertPublishable();
        const lease = await options.store.openStage(work.captureId);
        try {
          captured.assertPublishable();
          const readback = await lease.transfer(captured.directory);
          const verified = await verifyScopedBackup(readback, boundScope, captured.verification);
          captured.assertPublishable();
          work.beforePublish();
          await lease.publish();
          work.assertAuthorized();
          return verified;
        } finally {
          await lease.dispose();
        }
      } finally {
        await captured.dispose();
      }
    },
  };
}
