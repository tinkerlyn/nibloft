import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { newOperation } from "../change-context.js";
import { writeInitialContent, type ProseMirrorNode } from "../collab.js";
import { openDb } from "../db/index.js";
import { attachments, instanceSettings, pages, users, workspaceMembers, workspaces } from "../db/schema.js";
import { FolderStore, uploadsDir } from "../files.js";
import { withLocale } from "../i18n.js";
import { runFileImport, type FileImportServerJob, type ImportLimits } from "../import-files.js";
import type { ScopedBackupScope } from "../scoped-backup.js";
import { getInstanceSettings } from "../settings.js";
import type { ScopedBackupDrillInput } from "./backup-destination-binding.js";
import { readRestoreProjection, stageRestoreArchive } from "./scoped-restore-archive.js";
import { verifyRestoreProjection } from "./scoped-restore-checks.js";

const MiB = 1024 * 1024;
const defaultLimits: ImportLimits = { maxFileBytes: 500 * MiB, maxTotalBytes: 2000 * MiB, maxEntries: 20_000 };

export interface ScopedRestoreOptions {
  scope: ScopedBackupScope;
  /** Existing private directory outside the live data tree. The drill owns only its new child directory. */
  scratchRoot: string;
  limits?: ImportLimits;
  /** Total compressed size of the readback snapshot, including the manifest. */
  maxBackupBytes?: number;
}

class ScopedRestoreError extends Error {
  constructor(readonly code: "scope_not_allowed" | "staging_failed" | "archive_invalid" | "import_failed" | "content_mismatch" | "cleanup_failed") {
    super(`Scoped restore: ${code}`);
  }
}

async function privateDirectory(directory: string) {
  const real = await fs.realpath(directory);
  const stat = await fs.lstat(directory);
  if (!stat.isDirectory() || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
    throw new ScopedRestoreError("staging_failed");
  }
  return real;
}

function importJob(userId: string, workspaceId: string): FileImportServerJob {
  return {
    id: randomUUID(),
    userId,
    workspaceId,
    parentId: null,
    status: "running",
    phase: "read",
    done: 0,
    total: 0,
    report: { pages: 0, databases: 0, rows: 0, files: 0, links: 0, notes: {}, details: {} },
    created: [],
    error: null,
    startedAt: Date.now(),
    undone: false,
    sources: [],
  };
}

/** Opt-in callback for one scope. It needs no production app, settings, credentials or file store. */
export function scopedRestoreDrill(options: ScopedRestoreOptions): (input: ScopedBackupDrillInput) => Promise<void> {
  const scope = { ...options.scope };
  const scratchRoot = path.resolve(options.scratchRoot);
  const limits = { ...(options.limits ?? defaultLimits) };
  const maxBackupBytes = options.maxBackupBytes ?? 2000 * MiB;
  if (
    (scope.kind !== "account" && scope.kind !== "team") ||
    typeof scope.id !== "string" ||
    !scope.id ||
    [maxBackupBytes, limits.maxFileBytes, limits.maxTotalBytes, limits.maxEntries].some((value) => !Number.isSafeInteger(value) || value <= 0)
  )
    throw new ScopedRestoreError("scope_not_allowed");

  return async (input) => {
    if (input.scope.kind !== scope.kind || input.scope.id !== scope.id) throw new ScopedRestoreError("scope_not_allowed");
    let authorityFailure: { error: unknown } | undefined;
    function authorize() {
      if (authorityFailure) throw authorityFailure.error;
      try {
        input.assertAuthorized();
      } catch (error) {
        authorityFailure = { error };
        throw error;
      }
    }
    let staging: string | undefined;
    let db: ReturnType<typeof openDb> | undefined;
    let failure: { error: unknown } | undefined;
    let phase: ScopedRestoreError["code"] = "staging_failed";
    try {
      authorize();
      const root = await privateDirectory(scratchRoot);
      const source = await privateDirectory(input.directory);
      const relative = path.relative(source, root);
      if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
        throw new ScopedRestoreError("staging_failed");
      }
      authorize();
      staging = await fs.mkdtemp(path.join(root, "nibloft-scoped-restore-"));
      const snapshot = path.join(staging, "snapshot");
      const dataDir = path.join(staging, "data");
      const store = new FolderStore(uploadsDir(dataDir));
      await fs.mkdir(snapshot, { mode: 0o700 });
      await fs.mkdir(store.dir, { recursive: true, mode: 0o700 });
      phase = "archive_invalid";
      const manifest = await stageRestoreArchive({ ...input, scope, assertAuthorized: authorize }, source, snapshot, maxBackupBytes);
      authorize();
      phase = "staging_failed";
      const target = (db = openDb(":memory:"));
      const userId = randomUUID();
      target.insert(users).values({ id: userId, name: "Restore drill", email: "restore-drill@example.invalid", passwordHash: "!" }).run();
      // Set local creation switches without changing the process-wide locale and preferences of a live app.
      target
        .insert(instanceSettings)
        .values({
          id: "default",
          config: { ...getInstanceSettings(target), pageTypes: { file: true, notebook: true, whiteboard: true } },
        })
        .run();
      const sourceIds = new Set([scope.id, ...manifest.workspaces.map(({ id }) => id)]);
      const destinationIds = new Set<string>([userId]);
      for (const workspace of manifest.workspaces) {
        authorize();
        if (!workspace.archives.length) continue;
        phase = "staging_failed";
        const workspaceId = randomUUID();
        destinationIds.add(workspaceId);
        target.insert(workspaces).values({ id: workspaceId, name: "Restore drill", kind: "shared", createdBy: userId }).run();
        target.insert(workspaceMembers).values({ workspaceId, userId, role: "owner" }).run();
        for (const archive of workspace.archives) {
          authorize();
          phase = "archive_invalid";
          const disk = path.join(snapshot, archive.name);
          const projection = await readRestoreProjection(disk, archive, limits, authorize);
          phase = "import_failed";
          const workDir = await fs.mkdtemp(path.join(staging, "import-"));
          const job = importJob(userId, workspaceId);
          authorize();
          await withLocale("en", async () => {
            await runFileImport({
              db: target,
              dataDir,
              store,
              workDir,
              limits,
              job,
              workspaceId,
              parentId: null,
              userId,
              change: newOperation("import", userId),
              uploads: [{ disk, name: archive.name, size: archive.bytes }],
              get collab(): never {
                throw new ScopedRestoreError("import_failed");
              },
              authorize,
              authorizePortable: authorize,
              writeDocument(id, doc, append) {
                authorize();
                const row = target.select({ doc: pages.contentJson, workspaceId: pages.workspaceId }).from(pages).where(eq(pages.id, id)).get();
                if (row?.workspaceId !== workspaceId || destinationIds.has(id)) throw new ScopedRestoreError("import_failed");
                const prior = row.doc as ProseMirrorNode | null;
                const body = append ? { type: "doc", content: [...(prior?.content ?? []), ...(doc.content ?? [])] } : doc;
                writeInitialContent(target, id, body);
              },
            });
            authorize();
            if (Object.values(job.report.notes).some((count) => count > 0)) throw new ScopedRestoreError("import_failed");
            phase = "content_mismatch";
            await verifyRestoreProjection(target, dataDir, job, archive, projection, sourceIds, destinationIds, authorize);
          });
          await fs.rm(workDir, { recursive: true, force: true });
        }
      }
      phase = "content_mismatch";
      if ([...destinationIds].some((id) => sourceIds.has(id))) throw new ScopedRestoreError(phase);
      const expected = new Set(
        target
          .select({ id: attachments.id })
          .from(attachments)
          .all()
          .map(({ id }) => id),
      );
      const actual = await fs.readdir(store.dir, { withFileTypes: true });
      if (expected.size !== actual.length || actual.some((file) => !file.isFile() || !expected.has(file.name))) throw new ScopedRestoreError(phase);
      authorize();
    } catch {
      // The machine worker's trusted authority exception carries its blocked/held classification. All archive errors are opaque.
      failure = authorityFailure ?? { error: new ScopedRestoreError(phase) };
    } finally {
      try {
        try {
          db?.$client.close();
        } finally {
          if (staging) await fs.rm(staging, { recursive: true, force: true });
        }
      } catch {
        failure = { error: new ScopedRestoreError("cleanup_failed") };
      }
    }
    if (failure) throw failure.error;
    authorize();
  };
}
